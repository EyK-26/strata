/** Boots an application for its tests, over a copy of the test database and with fakes around it. */

import assert from 'node:assert/strict';

import { RedisClient } from 'bun';

import {
	CACHE_TOKEN,
	CORE_HTTP_METRICS_TOKEN,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	QUEUE_TOKEN,
} from '#core/contracts/serviceTokens';
import { service, type ServiceDeclaration, valueService } from '#core/contracts/services';
import { csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import { flashSessionOptionsFromEnvironment } from '#core/http/flashSession';
import { refusedFormErrors } from '#core/http/formState';
import { isProductionEnv } from '#core/runtime/appEnv';

import type { BootstrappedApp } from '../application/boot';
import {
	type ApplicationDefinition,
	buildApplication,
	findApplicationRoot,
} from '../application/definition';
import { APPLICATION_QUEUE } from '../application/services';
import { LISTENABLE_EVENT_BUS_TOKEN } from '../eventBusToken';
import { EVENTS_TOKEN } from '../events';
import { createInProcessHandler } from '../web/server';

import { createTestAccounts } from './accounts';
import { bunTest } from './bunTest';
import type { ClientHost } from './client';
import { prepareTestDatabase, type TestDatabase } from './database';
import { eventFake, httpFake, mailFake, notificationFake, queueFake, storageFake } from './fakes';

type Environment = Readonly<Record<string, string | undefined>>;

export interface UseApplicationOptions {
	/** The application, for a test outside its directory; `src/app.ts` by default. */
	readonly app?: ApplicationDefinition;
	/** The directory that holds `src/app.ts`; found from the working directory by default. */
	readonly root?: string;
	/** Keep the application's cache and queue drivers, on the Redis of TEST_REDIS_URL. */
	readonly redis?: boolean;
	/** Settings for this file, over the environment and the test defaults. */
	readonly environment?: Environment;
	/** Replace a registered service by its token. */
	readonly services?: readonly ServiceDeclaration[];
}

/** Requests of a suite all come from one address: the limits are for real visitors. */
const UNLIMITED = {
	RATE_LIMIT_PER_MINUTE: '1000000000',
	LOGIN_RATE_LIMIT_PER_WINDOW: '1000000000',
	REGISTER_RATE_LIMIT_PER_WINDOW: '1000000000',
};

/** The keys of one run's Redis drivers: queued jobs and cached values. */
async function deleteKeys(url: string, prefix: string): Promise<void> {
	const client = new RedisClient(url);

	try {
		let cursor = '0';

		do {
			const [next, keys]: [string, string[]] = await client.send('SCAN', [
				cursor,
				'MATCH',
				`*${prefix}*`,
				'COUNT',
				'1000',
			]);

			if (keys.length) {
				await client.send('DEL', keys);
			}

			cursor = next;
		} while (cursor !== '0');
	} finally {
		client.close();
	}
}

/** One error record of the application's log, as a failure message shows it. */
export function errorLine(line: string): string | undefined {
	const record = JSON.parse(line);

	if (record.level !== 'error') {
		return undefined;
	}

	const error = record.error;

	if (!error) {
		return record.message;
	}

	const frames = String(error.stack ?? '')
		.split('\n')
		.filter((frame) => /^\s*at /.test(frame) && !frame.includes('node_modules'))
		.slice(0, 3)
		.map((frame) => `\n    ${frame.trim()}`)
		.join('');

	return `${error.name}: ${error.message}${frames}`;
}

async function applicationDefinition(
	options: UseApplicationOptions,
): Promise<{ app: ApplicationDefinition; root: string | undefined }> {
	if (options.app) {
		return { app: options.app, root: options.root };
	}

	const root = options.root ?? findApplicationRoot(process.cwd());

	if (!root) {
		throw new Error(
			`No src/app.ts above ${process.cwd()}: run bun run test in the application's directory.`,
		);
	}

	const { default: app } = await import(`${root}/src/app.ts`);

	return { app, root };
}

/** What decides how an application boots: equal requests may be served by one. */
export async function askedApplication(options: UseApplicationOptions) {
	const { environment = {}, redis = false, services = [] } = options;

	const input: Environment = {
		...process.env,
		...environment,
		...(redis ? {} : { CACHE_DRIVER: 'array', QUEUE_DRIVER: 'sync' }),
	};

	return { ...(await applicationDefinition(options)), input, environment, redis, services };
}

export type AskedApplication = Awaited<ReturnType<typeof askedApplication>>;

/** The boot behind useApplication(), without its hooks. */
export async function startTestApplication(asked: AskedApplication) {
	const { app, root, input } = asked;

	if (isProductionEnv(input)) {
		throw new Error(
			'useApplication() refuses a production environment: unset APP_ENV and NODE_ENV, then run bun run test.',
		);
	}

	const database = await prepareTestDatabase(app, input, root);

	// The database and Redis settings name what the tests made, as does the prefix of a run's Redis
	// keys; every other setting may be overridden.
	const overrides = Object.entries(asked.environment).filter(
		([name]) =>
			!name.endsWith('DATABASE_URL') &&
			!name.endsWith('REDIS_URL') &&
			!(asked.redis && name === 'APP_KEY_PREFIX'),
	);

	const environment: Environment = Object.freeze({
		...database.environment,
		...UNLIMITED,
		...Object.fromEntries(overrides),
	});

	const mail = mailFake();

	const notifications = notificationFake();

	const queue = queueFake();

	const events = eventFake();

	const storage = storageFake();

	const http = httpFake();

	const lines: string[] = [];

	const bus = events.bus();

	const replaced = new Set(asked.services.map(({ token }) => token));

	const services = [
		service(QUEUE_TOKEN, {
			lifetime: 'application',
			dependencies: [APPLICATION_QUEUE] as const,
			create: (selected) => queue.wrap(selected.capabilities.dispatcher),
		}),
		valueService(EVENTS_TOKEN, bus),
		valueService(LISTENABLE_EVENT_BUS_TOKEN, bus),
	].filter(({ token }) => !replaced.has(token));

	let booted: BootstrappedApp | undefined;

	// Before the boot, so that nothing it sends leaves the test either.
	http.install();

	try {
		const composed = await buildApplication(app, { root, environment });

		booted = await composed.boot({
			environment,
			testing: {
				mail: mail.driver,
				notified: notifications.record,
				log: { write: (line: string) => void lines.push(line) },
				storage: storage.driver,
				services: [...services, ...asked.services],
			},
		});
		// One the application caught fails the boot as well.
		http.verify();
	} catch (error) {
		await booted?.application.stop();
		http.restore();
		await database.release();
		throw error;
	}

	const { testTools } = booted;

	assert(testTools && booted.mode === 'command', 'This boot has no test tools.');

	// What the application reads: these settings with its definition's own defaults.
	const resolved = testTools.environment;

	const inProcess = createInProcessHandler(testTools.http());

	// Account mail goes out after its response: a test reads it once the answer is back.
	const dispatch = Object.assign(
		async (request: Request) => {
			const response = await inProcess(request);

			await testTools.accountMailSent();

			return response;
		},
		{ drain: inProcess.drain },
	);

	const origin = new URL(resolved.APP_URL ?? 'http://test.local').origin;

	const csrf =
		resolved.SESSION_SECRET?.trim() || resolved.CSRF_SECRET?.trim()
			? csrfTokenOptionsFromEnvironment(resolved)
			: undefined;

	const host: ClientHost = {
		origin,
		csrf,
		url: (name, params) => String(Reflect.apply(booted.url, undefined, [name, params])),
		dispatch,
		// Only an application with web forms has the settings, so they are read for such a cookie.
		formErrors: (cookies) =>
			cookies.some((cookie) => cookie.includes('_form='))
				? refusedFormErrors(cookies, flashSessionOptionsFromEnvironment(resolved))
				: undefined,
		mark: () => lines.length,
		async errorsSince(mark) {
			// The log is delivered after the response.
			await Bun.sleep(20);

			return lines.slice(mark).flatMap((line) => errorLine(line) ?? []);
		},
	};

	const accounts = createTestAccounts(testTools);

	const { container } = booted.context;

	let schedule: ReturnType<typeof booted.schedule> | undefined;

	// The run's own prefix, which the test settings made; another is left alone.
	const prefix = database.environment.APP_KEY_PREFIX;

	const clearRedis = async () => {
		if (resolved.REDIS_URL && prefix?.startsWith('test-')) {
			await deleteKeys(resolved.REDIS_URL, prefix);
		}
	};

	return {
		asked,
		booted,
		environment: resolved,
		host,
		subdomains: typeof app.workspaces === 'object' && app.workspaces.subdomains === true,
		accounts,
		mail,
		notifications,
		queue,
		events,
		storage,
		http,
		database: database satisfies TestDatabase,
		schedule: () => {
			schedule ??= booted.schedule();

			return schedule;
		},
		tools: testTools,
		async reset() {
			await database.reset();
			await container.resolve(CACHE_TOKEN).flush();
			await clearRedis();
			container.resolve(CORE_HTTP_THROTTLE_STORE_TOKEN).clear();
			container.resolve(CORE_HTTP_METRICS_TOKEN).clear();
			lines.splice(0);
			mail.clear();
			notifications.clear();
			queue.clear();
			events.clear();
			storage.clear();
			http.clear();
			schedule = undefined;
			bunTest.setSystemTime();
		},
		/** Leaves nothing of this file; says whether another one may use the application. */
		async rest(): Promise<boolean> {
			await dispatch.drain();
			await this.reset();
			http.restore();

			return booted.application.state.phase === 'ready' && !(await database.altered());
		},
		async stop() {
			try {
				await dispatch.drain();

				const stopped = await booted.application.stop();

				assert(stopped.successful, 'The application did not stop cleanly.');
				await clearRedis();
			} finally {
				http.restore();
				await database.release();
			}
		},
	};
}

export type Started = Awaited<ReturnType<typeof startTestApplication>>;
