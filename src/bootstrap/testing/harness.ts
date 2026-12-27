/**
 * `useApplication()`: one application per test file, booted over a copy of the test database
 * and reset before every test.
 */

import assert from 'node:assert/strict';

import { RedisClient } from 'bun';

import { CACHE_TOKEN, QUEUE_TOKEN } from '#core/contracts/serviceTokens';
import { service, type ServiceDeclaration, valueService } from '#core/contracts/services';
import type { TransactionSession } from '#core/database/session';
import { csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import { flashSessionOptionsFromEnvironment } from '#core/http/flashSession';
import { refusedFormErrors } from '#core/http/formState';
import { isProductionEnv } from '#core/runtime/appEnv';
import { StorageManager } from '#core/storage/storage';
import type { TenantContext } from '#core/tenant/tenantContext';
import { runWithTenant } from '#core/tenant/tenantContext';

import type { BootstrappedApp } from '../application/compose';
import {
	type ApplicationDefinition,
	buildApplication,
	findApplicationRoot,
} from '../application/definition';
import { APPLICATION_QUEUE } from '../application/services';
import { LISTENABLE_EVENT_BUS_TOKEN } from '../eventBusToken';
import { EVENTS_TOKEN } from '../events';
import { createInProcessHandler } from '../web/server';

import {
	type ActingAsOptions,
	createTestAccounts,
	type RunOptions,
	type TestUser,
	type TestUserOptions,
} from './accounts';
import { type ClientHost, createClient, type TestCalls } from './client';
import { prepareTestDatabase, type TestDatabase } from './database';
import { eventFake, httpFake, mailFake, notificationFake, queueFake, storageFake } from './fakes';
import { runTestSchedule } from './schedule';

type Environment = Readonly<Record<string, string | undefined>>;

// Required, not imported: Node would refuse the `bun:` specifier before the entry's own
// message could say that the package needs Bun.
const {
	afterAll,
	beforeAll,
	beforeEach,
	onTestFinished,
	setSystemTime,
}: typeof import('bun:test') = import.meta.require('bun:test');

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

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

type Where = Readonly<Record<string, unknown>>;

/** What a clause of an assertion compares a column with; `undefined` would be compared to nothing. */
function compared([name, value]: readonly [string, unknown]): void {
	if (value === undefined) {
		throw new TypeError(
			`Column "${name}" is undefined in the assertion: pass its value, or null for IS NULL.`,
		);
	}
}

/** Starts with the table or the column PostgreSQL did not find. */
function unknownName(error: unknown, table: string): unknown {
	for (let cause = error; cause; cause = Reflect.get(Object(cause), 'cause')) {
		const state = Reflect.get(Object(cause), 'errno');

		if (state === '42P01') {
			return new Error(`Table "${table}" does not exist.`, { cause: error });
		}

		if (state === '42703') {
			const message = String(Reflect.get(Object(cause), 'message')).replace(/^column/, 'Column');

			return new Error(
				`${message.replace(/ of relation .*| does not exist.*/, '')} does not exist in table "${table}".`,
				{
					cause: error,
				},
			);
		}
	}

	return error;
}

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

function column(name: string): string {
	if (!IDENTIFIER.test(name)) {
		throw new TypeError(`"${name}" is not a table or column name.`);
	}

	return `"${name}"`;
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
			`No src/app.ts above ${process.cwd()}: run bun test in the application's directory.`,
		);
	}

	const { default: app } = await import(`${root}/src/app.ts`);

	return { app, root };
}

/** The boot behind useApplication(), without its hooks. */
export async function startTestApplication(options: UseApplicationOptions) {
	const { app, root } = await applicationDefinition(options);

	const input: Environment = {
		...process.env,
		...options.environment,
		...(options.redis ? {} : { CACHE_DRIVER: 'array', QUEUE_DRIVER: 'sync' }),
	};

	if (isProductionEnv(input)) {
		throw new Error(
			'useApplication() refuses a production environment: unset APP_ENV and NODE_ENV, then run bun test.',
		);
	}

	const database = await prepareTestDatabase(app, input, root);

	// The database and Redis settings name what the tests made, as does the prefix of a run's Redis
	// keys; every other setting may be overridden.
	const overrides = Object.entries(options.environment ?? {}).filter(
		([name]) =>
			!name.endsWith('DATABASE_URL') &&
			!name.endsWith('REDIS_URL') &&
			!(options.redis && name === 'APP_KEY_PREFIX'),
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

	const replaced = new Set(options.services?.map(({ token }) => token));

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
				services: [...services, ...(options.services ?? [])],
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

	const inProcess = createInProcessHandler({ routes: booted.routes, environment: resolved });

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

	let schedule: ReturnType<typeof booted.schedule> | undefined;

	// The run's own prefix, which the test settings made; another is left alone.
	const prefix = database.environment.APP_KEY_PREFIX;

	const clearRedis = async () => {
		if (resolved.REDIS_URL && prefix?.startsWith('test-')) {
			await deleteKeys(resolved.REDIS_URL, prefix);
		}
	};

	return {
		booted,
		environment: resolved,
		host,
		subdomains: app.tenants?.subdomains === true,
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
			await booted.context.container.resolve(CACHE_TOKEN).flush();
			await clearRedis();
			lines.splice(0);
			mail.clear();
			notifications.clear();
			queue.clear();
			events.clear();
			storage.clear();
			http.clear();
			schedule = undefined;
			setSystemTime();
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

type Started = Awaited<ReturnType<typeof startTestApplication>>;

let inUse = false;

/**
 * The application of this test file. Call it once, at the top of the file: it boots before the
 * first test and stops after the last.
 */
export function useApplication(options: UseApplicationOptions = {}) {
	let started: Started | undefined;

	const state = (): Started => {
		assert(started, 'The application is available inside tests and their hooks.');

		return started;
	};

	/** Whether a test is running, and whether one has run: data made before is reset away. */
	let testing = false;

	const inTest = (): Started => {
		assert(
			testing,
			'The database is reset before every test: create data in the test, in beforeEach or in afterEach, not in beforeAll.',
		);

		return state();
	};

	const guest = createClient(
		() => state().host,
		'guest',
		async () => undefined,
	);

	beforeAll(async () => {
		assert(!inUse, 'Call useApplication() once in a test file.');

		inUse = true;
		started = await startTestApplication(options);
	}, 120_000);

	/** After every afterEach, so that one of the file may still use the application. */
	const finished = () => {
		testing = false;
		started?.http.verify();
	};

	beforeEach(async () => {
		// Bun refuses this in a concurrent test, and the tests of a file share one database.
		onTestFinished(finished);
		testing = true;

		// A failed boot has already been reported; the tests that follow say why they cannot run.
		await state().reset();
		guest.reset();
	}, 30_000);

	afterAll(async () => {
		const running = started;

		started = undefined;
		inUse = false;
		setSystemTime();
		await running?.stop();
	}, 60_000);

	async function rows(table: string, where: Where, run: RunOptions) {
		const entries = Object.entries(where);

		entries.forEach(compared);

		const conditions = entries.map(([name, value], index) =>
			value === null ? `${column(name)} IS NULL` : `${column(name)} = $${index + 1}`,
		);

		const query = async (db: TransactionSession) => {
			const [matching] = await db.execute<{ count: number | string }>({
				text: `SELECT count(*) AS count FROM ${column(table)}${
					conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''
				}`,
				params: entries.map(([, value]) => value).filter((value) => value !== null),
			});

			const sample = await db.execute({
				text: `SELECT * FROM ${column(table)} LIMIT 5`,
				params: [],
			});

			return { count: Number(matching?.count), sample };
		};

		try {
			return await state().accounts.run(query, run);
		} catch (error) {
			throw unknownName(error, table);
		}
	}

	const described = (table: string, where: Where, sample: readonly unknown[]) =>
		`"${table}" matching ${JSON.stringify(where)}; the table holds: ${sample.length ? sample.map((row) => JSON.stringify(row).slice(0, 300)).join(' ') : 'nothing'}`;

	const calls: TestCalls = guest.calls;

	/** A workspace's subdomain; workspace 1 is on the APP_URL host. */
	const workspaceHost = async (workspace: number | string | TenantContext) => {
		const { accounts, host } = state();

		const tenant =
			typeof workspace === 'number' ? await accounts.findWorkspace(workspace) : workspace;

		const slug = typeof tenant === 'string' ? tenant : tenant.id === 1 ? undefined : tenant.slug;

		return slug === undefined ? undefined : `${slug}.${new URL(host.origin).host}`;
	};

	return Object.freeze({
		...calls,
		/** The settings the application booted with, for a second boot such as a worker. */
		get environment() {
			return state().environment;
		},
		/** The booted application. */
		get app() {
			return state().booted;
		},
		user: async (input?: TestUserOptions) => inTest().accounts.user(input),
		/** A client signed in as `user`, with a session cookie or an API token. */
		actingAs(user: Pick<TestUser, 'id' | 'workspaceId'>, acting: ActingAsOptions = {}): TestCalls {
			return createClient(
				() => state().host,
				`user ${user.id}`,
				() => state().accounts.credential(user, acting, state().host.origin),
				async () =>
					state().subdomains && user.workspaceId !== undefined
						? workspaceHost(user.workspaceId)
						: undefined,
			).calls;
		},
		/**
		 * A visitor who is not signed in, on the host of a workspace named by its slug or id.
		 * Needs `tenants.subdomains`.
		 */
		visiting(workspace: number | string | TenantContext): TestCalls {
			return createClient(
				() => state().host,
				'guest',
				async () => undefined,
				async () => {
					if (!state().subdomains) {
						throw new TypeError('app.visiting() needs tenants.subdomains.');
					}

					return workspaceHost(workspace);
				},
			).calls;
		},
		workspace: async (slug?: string) => inTest().accounts.workspace(slug),
		run: async <T>(work: (db: TransactionSession) => T | Promise<T>, run?: RunOptions) =>
			inTest().accounts.run(work, run),
		async assertDatabaseHas(table: string, where: Where, run: RunOptions = {}) {
			const { count, sample } = await rows(table, where, run);

			if (!count) {
				throw new Error(`Expected a row in ${described(table, where, sample)}`);
			}
		},
		async assertDatabaseMissing(table: string, where: Where, run: RunOptions = {}) {
			const { count, sample } = await rows(table, where, run);

			if (count) {
				throw new Error(`Expected no row in ${described(table, where, sample)}`);
			}
		},
		async assertDatabaseCount(
			table: string,
			expected: number,
			where: Where = {},
			run: RunOptions = {},
		) {
			const { count, sample } = await rows(table, where, run);

			if (count !== expected) {
				throw new Error(
					`Expected ${expected} rows, not ${count}, in ${described(table, where, sample)}`,
				);
			}
		},
		get mail() {
			return state().mail.api;
		},
		get notifications() {
			return state().notifications.api;
		},
		get queue() {
			return state().queue.api;
		},
		get events() {
			return state().events.api;
		},
		get storage() {
			const { files } = state().storage;

			const has = (path: string, run: RunOptions) => {
				const manager = new StorageManager(state().storage.driver, {
					workspaceScoped: state().tools.operations !== undefined,
				});

				if (!state().tools.operations) {
					return manager.exists(path);
				}

				const workspace = run.workspace ?? 1;

				return Promise.resolve(
					runWithTenant(
						{ id: typeof workspace === 'object' ? workspace.id : workspace, slug: 'test' },
						() => manager.exists(path),
					),
				);
			};

			return {
				async assertExists(path: string, run: RunOptions = {}) {
					if (!(await has(path, run))) {
						throw new Error(
							`Expected the file "${path}"; stored: ${[...files.keys()].join(', ') || 'nothing'}.`,
						);
					}
				},
				async assertMissing(path: string, run: RunOptions = {}) {
					if (await has(path, run)) {
						throw new Error(`Expected no file "${path}".`);
					}
				},
				assertNothingStored() {
					if (files.size) {
						throw new Error(`Expected no files; stored: ${[...files.keys()].join(', ')}.`);
					}
				},
			};
		},
		/** Outbound requests: fake their answers; any other request fails the test. */
		get http() {
			return state().http.api;
		},
		outbox: Object.freeze({
			/** Process the deliveries that are due, with their listeners. */
			async drain({ maxDeliveries = 100 }: { maxDeliveries?: number } = {}) {
				let processed = 0;

				while (processed < maxDeliveries && (await state().tools.outbox.processNext({}))) {
					processed++;
				}

				return Object.freeze({ processed, reachedLimit: processed === maxDeliveries });
			},
		}),
		schedule: Object.freeze({
			/** Run the scheduled tasks that are due at `now`; returns how many ran. */
			async run(now: Date = new Date()) {
				const { schedule, tools } = state();

				return runTestSchedule(await schedule(), now, tools.operations ?? tools.invoke);
			},
		}),
		/** Set the application's clock; the database keeps its own. */
		travelTo: (date: Date) => void setSystemTime(date),
		travelBack: () => void setSystemTime(),
	});
}

export type TestHarness = ReturnType<typeof useApplication>;

export type { TenantContext };
