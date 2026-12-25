import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CORE_AUTH_TOKEN } from '@getstrata/bootstrap/config';
import type { AppModule, ModuleServices } from '@getstrata/bootstrap/contracts';
import { defineEventListener } from '@getstrata/bootstrap/listeners';
import { type Context, defineRoutes, get } from '@getstrata/bootstrap/routes';
import type { Application } from '@getstrata/core/contracts/application';
import {
	CORE_CACHE_TOKEN,
	CORE_EVENT_BUS_TOKEN,
	CORE_FAILED_JOB_REPLAYER_TOKEN,
	CORE_LOGGER_TOKEN,
	CORE_MAIL_TOKEN,
	CORE_POLICY_REGISTRY_TOKEN,
	CORE_QUEUE_TOKEN,
	CORE_STORAGE_TOKEN,
	CORE_TRACING_RUNTIME_TOKEN,
} from '@getstrata/core/contracts/serviceTokens';
import { service, type ServiceDeclaration, valueService } from '@getstrata/core/contracts/services';
import {
	createServiceToken,
	type ServiceToken,
	serviceTokenName,
} from '@getstrata/core/contracts/token';
import { defineModel, field } from '@getstrata/core/database/model';
import { defineDurableListener } from '@getstrata/core/events/outbox';
import type { MailSender } from '@getstrata/core/mail/mailer';
import { defineJob, Job, type JobContext } from '@getstrata/core/queue/job';
import { SQL } from 'bun';

import {
	type ApplicationAuthServices,
	composeDefinition,
} from '../../src/bootstrap/application/compose';
/**
 * Every framework service has one public token, an application service can depend on each, and
 * those tokens and the application's own resolve wherever the application runs code.
 */
import { APPLICATION_SETTINGS } from '../../src/bootstrap/config';
import {
	APPLICATION_ENVIRONMENT,
	APPLICATION_INVOKE,
	APPLICATION_OUTBOX,
	APPLICATION_URL,
} from '../../src/bootstrap/moduleServices';
import {
	createIsolatedPostgres,
	isolatedConnection,
	type IsolatedPostgres,
} from '../helpers/isolatedPostgres';

const roots: string[] = [];

const databases: IsolatedPostgres[] = [];

const owners: Application[] = [];

afterEach(async () => {
	for (const owner of owners.splice(0)) {
		await owner.stop({ reason: 'TEST_DONE' });
	}

	for (const database of databases.splice(0)) {
		await database.drop();
	}

	for (const root of roots.splice(0)) {
		await rm(root, { recursive: true, force: true });
	}
});

const GREETING = createServiceToken<{ text: string }>('probe.greeting');

const TOKENS = {
	url: APPLICATION_URL,
	mail: CORE_MAIL_TOKEN,
	cache: CORE_CACHE_TOKEN,
	storage: CORE_STORAGE_TOKEN,
	queue: CORE_QUEUE_TOKEN,
	events: CORE_EVENT_BUS_TOKEN,
	logger: CORE_LOGGER_TOKEN,
	outbox: APPLICATION_OUTBOX,
	invoke: APPLICATION_INVOKE,
	environment: APPLICATION_ENVIRONMENT,
	own: GREETING,
};

type Resolved = Readonly<Record<string, unknown>>;

/** An application service built on every one of them. */
const EVERYTHING = createServiceToken<Resolved>('probe.everything');

const everything = service(EVERYTHING, {
	dependencies: Object.values(TOKENS),
	create: (...values): Resolved =>
		Object.fromEntries(Object.keys(TOKENS).map((name, index) => [name, values[index]])),
});

function resolveAll(resolve: <T>(token: ServiceToken<T>) => T): Resolved {
	return Object.fromEntries(
		Object.entries(TOKENS).map(([name, token]) => [name, resolve(token as ServiceToken<unknown>)]),
	);
}

const seen = new Map<string, Resolved>();

const DefinedProbe = defineJob<Record<string, never>, typeof TOKENS>({
	name: 'probe.defined',
	dependencies: TOKENS,
	handle: (_payload, _context, services) => void seen.set('defined job', services),
});

class ClassProbe extends Job {
	static override readonly jobName = 'probe.class';

	override async handle(_payload: object, context?: JobContext) {
		const services = context?.services;

		if (services) {
			seen.set('job cache', { cache: context.cache });
			seen.set(
				'class job',
				resolveAll((token) => services.resolve(token)),
			);
		}
	}
}

class Note extends defineModel({
	table: 'note',
	fields: { id: field.number(), body: field.string() },
}) {
	static $fillable = ['body'] as const;
	static $timestamps = false;
}

const AUTH = createServiceToken<ApplicationAuthServices>('probe.auth');

class ProbeController {
	constructor(private readonly services: ModuleServices) {
		seen.set(
			'controller',
			resolveAll((token) => services.resolve(token)),
		);
	}

	index(context: Context) {
		seen.set('controller links', { url: context.url });

		const { cache, events, logger, mail, storage, queue, outbox, url } = this.services;

		seen.set('controller getters', { cache, events, logger, mail, storage, queue, outbox, url });

		return {};
	}
}

const probeModule: AppModule = {
	name: 'probe',
	schedule(_schedule, services: ModuleServices) {
		seen.set(
			'module schedule',
			resolveAll((token) => services.resolve(token)),
		);

		return undefined;
	},
	routes: defineRoutes({
		probe: get('/controller', [ProbeController, 'index'], { auth: 'public-read' }),
	}),
};

async function fixture(providers: readonly ServiceDeclaration[] = []) {
	seen.clear();

	const database = await createIsolatedPostgres('service_tokens');

	databases.push(database);

	const { withMigrationDatabase } = await import('../../src/bootstrap/databaseCommands');

	const { createOutboxMigration } = await import('../../src/core/events/outbox/migration');

	await withMigrationDatabase(
		isolatedConnection(database),
		(db) => createOutboxMigration('test', { rls: false }).up(db),
		{ environment: { MIGRATION_DATABASE_URL: database.url }, grantRuntimePrivileges: false },
	);
	const root = await mkdtemp(join(tmpdir(), 'strata-service-tokens-'));

	roots.push(root);
	let accountMail: MailSender | undefined;

	let delivered: () => void = () => {};

	const delivery = new Promise<void>((resolve) => {
		delivered = resolve;
	});

	const app = composeDefinition<ApplicationAuthServices>({
		root,
		database: () => isolatedConnection(database),
		tenancy: 'none',
		frontend: 'api',
		register: {
			models: [Note],
			providers: [
				everything,
				service(GREETING, { create: () => ({ text: 'Hello' }) }),
				...providers,
			],
			modules: [probeModule],
			jobs: [DefinedProbe, ClassProbe],
			listeners: [
				defineEventListener('probe.event', {
					dependencies: TOKENS,
					handle: (_payload, _context, services) => void seen.set('event listener', services),
				}),
				defineDurableListener({
					name: 'probe.durable',
					event: 'probe.published',
					dependencies: TOKENS,
					handle: (_event, _context, services) => {
						seen.set('durable listener', services);
						delivered();
					},
				}),
			],
		},
		auth: {
			token: AUTH,
			create: ({ mail }) => {
				accountMail = mail;

				return {
					metadata: () => ({
						authenticate: async () =>
							({ status: 'absent', user: null, credentialSource: null }) as const,
						memberships: async () => [],
						workspaceAbilities: () => [],
						tenant: async () => null,
					}),
					config: {
						signatureSecret: 'probe-secret',
						sessionCookie: { cookieName: 'probe_session', production: false },
						passwordConfirmation: {
							secret: 'probe-secret',
							cookieName: 'probe',
							ttlSeconds: 60,
						},
					},
				};
			},
		},
	});

	const environment = {
		APP_ENV: 'development',
		APP_URL: 'http://localhost:3000',
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		FEATURE_PUBLIC_READS: 'true',
		SESSION_SECRET: 'probe-application-secret-of-sufficient-length',
		SIGNED_URL_SECRET: 'probe-application-signed-secret-of-sufficient-length',
		DATABASE_URL: database.url,
		PROBE: 'snapshot',
	};

	/** The same database selected for tests, which the testing tools require. */
	const testing = {
		...environment,
		APP_ENV: 'test',
		APP_DATABASE_URL: database.url,
		TEST_DATABASE_URL: database.url,
	};

	const sql = new SQL(database.url);

	await sql.unsafe('CREATE TABLE note (id SERIAL PRIMARY KEY, body TEXT NOT NULL)');
	await sql.close();

	const onConstructed = (owner: Application) => {
		owners.push(owner);

		return undefined;
	};

	return {
		app,
		environment,
		testing,
		onConstructed,
		delivery,
		accountMail: () => accountMail,
	};
}

/** The services a controller reads by name are the registered ones. */
function sameGetters(actual: Resolved | undefined, expected: Resolved) {
	for (const name of ['cache', 'events', 'logger', 'mail', 'storage', 'queue', 'outbox', 'url']) {
		expect({ name, same: actual?.[name] === expected[name] }).toEqual({ name, same: true });
	}
}

test('every framework and application token resolves wherever the application runs code', async () => {
	const { app, environment, onConstructed, delivery } = await fixture();

	const boot = await app.boot({
		mode: 'http',
		environment,
		migrate: false,
		onConstructed,
		server: { port: 0, native: { hostname: '127.0.0.1' } },
	});

	const expected = boot.context.container.resolve(EVERYTHING);

	expect(Object.keys(expected)).toEqual(Object.keys(TOKENS));
	expect(Reflect.get(expected.environment as object, 'PROBE')).toBe('snapshot');
	const same = (place: string, actual = seen.get(place), values = expected) => {
		for (const name of Object.keys(TOKENS)) {
			expect({ place, name, found: actual?.[name] !== undefined }).toEqual({
				place,
				name,
				found: true,
			});
			expect(actual?.[name]).toBe(values[name]);
		}
	};

	expect((await fetch(new URL('/api/v1/controller', boot.server?.url))).status).toBe(200);
	sameGetters(seen.get('controller getters'), expected);

	await boot.queue.dispatch(new DefinedProbe(), {});
	await boot.queue.dispatch(new ClassProbe(), {});
	await boot.context.container.resolve(CORE_EVENT_BUS_TOKEN).dispatch('probe.event', {});

	for (const place of ['controller', 'defined job', 'class job', 'event listener']) {
		same(place);
	}

	// The invocation a service receives reaches the application's database.
	const invoke = boot.context.container.resolve(APPLICATION_INVOKE);

	await invoke({ kind: 'command', actor: { kind: 'system', policy: 'probe' } }, ({ database }) =>
		database.transaction((tx) =>
			boot.context.container
				.resolve(APPLICATION_OUTBOX)
				.publish(tx, 'probe.published', {}, { tenantId: null }),
		),
	);

	const worker = await app.boot({
		mode: 'outbox-worker',
		environment,
		migrate: false,
		onConstructed,
	});

	const polling = worker.outboxWorker.start();

	await delivery;
	await worker.outboxWorker.stop();
	await polling;
	same('durable listener', undefined, worker.context.container.resolve(EVERYTHING));

	const command = await app.boot({ environment, onConstructed });

	const commandValues = command.context.container.resolve(EVERYTHING);

	same(
		'command',
		resolveAll((token) => command.services.resolve(token)),
		commandValues,
	);
	await command.schedule();
	same('module schedule', undefined, commandValues);
});

test('a test replaces a service by its token, and an unknown token is refused', async () => {
	const { app, testing: test, onConstructed, accountMail } = await fixture();

	const sent: string[] = [];

	const mail: MailSender = { send: async ({ to }) => void sent.push(to) };

	const boot = await app.boot({
		environment: test,
		onConstructed,
		testing: {
			services: [valueService(CORE_MAIL_TOKEN, mail), valueService(GREETING, { text: 'Hi' })],
		},
	});

	expect(boot.services.resolve(CORE_MAIL_TOKEN)).toBe(mail);
	expect(boot.services.resolve(EVERYTHING).mail).toBe(mail);
	expect(boot.services.resolve(EVERYTHING).own).toEqual({ text: 'Hi' });
	// Account mail is sent through the replacement too.
	await accountMail()?.send({ to: 'account@example.test', subject: 's', body: 't' });
	expect(sent).toEqual(['account@example.test']);

	await expect(
		app.boot({
			environment: test,
			onConstructed,
			testing: {
				services: [valueService(createServiceToken<string>('probe.unknown'), 'x')],
			},
		}),
	).rejects.toThrow('probe.unknown is overridden, but no service registers it');
});

test('every replaced service reaches the resolver, dependent services and jobs', async () => {
	const { app, testing, onConstructed } = await fixture();

	const { logger: _refused, ...replaceable } = TOKENS;

	for (const [name, token] of Object.entries(replaceable)) {
		const fake = { send() {}, dispatch() {}, publish() {} };

		seen.clear();

		const boot = await app.boot({
			mode: 'http',
			environment: testing,
			migrate: false,
			onConstructed,
			server: { port: 0, native: { hostname: '127.0.0.1' } },
			testing: { services: [valueService(token as ServiceToken<unknown>, fake)] },
		});

		const response = await fetch(new URL('/api/v1/controller', boot.server?.url));

		// The router's controller receives the replacement too.
		expect({ name, status: response.status }).toEqual({ name, status: 200 });
		expect({ name, resolved: seen.get('controller')?.[name] === fake }).toEqual({
			name,
			resolved: true,
		});
		sameGetters(seen.get('controller getters'), boot.context.container.resolve(EVERYTHING));

		expect({
			name,
			resolved: boot.context.container.resolve(token as ServiceToken<unknown>) === fake,
		}).toEqual({ name, resolved: true });
		expect({ name, dependent: boot.context.container.resolve(EVERYTHING)[name] === fake }).toEqual({
			name,
			dependent: true,
		});

		// A replaced queue runs no job, so there is no job to look from.
		if (name !== 'queue') {
			seen.clear();
			await boot.queue.dispatch(new ClassProbe(), {});
			expect({ name, job: seen.get('class job')?.[name] === fake }).toEqual({ name, job: true });

			if (name === 'cache') {
				expect(seen.get('job cache')?.cache).toBe(fake);
			}
		}

		await boot.application.stop({ reason: 'TEST_DONE' });
	}
});

test('invalidation after a model write goes to the replaced cache and queue', async () => {
	const { app, testing, onConstructed } = await fixture();

	const flushed: string[] = [];

	const queued: string[] = [];

	const cache = {
		tags: (...tags: string[]) => ({
			flush: async () => {
				flushed.push(...tags);
				throw new Error('cache unavailable');
			},
		}),
	};

	const queue = {
		dispatch: async (job: object) => void queued.push(job.constructor.name),
	};

	const boot = await app.boot({
		environment: testing,
		onConstructed,
		testing: {
			services: [
				valueService(CORE_CACHE_TOKEN, cache as never),
				valueService(CORE_QUEUE_TOKEN, queue as never),
			],
		},
	});

	// The invocation a service receives selects the model scope of a single workspace.
	const invoke = boot.services.resolve(APPLICATION_INVOKE);

	await invoke({ kind: 'command', actor: { kind: 'system', policy: 'probe' } }, async () => {
		await Note.create({ body: 'first' });
		expect(await Note.all()).toHaveLength(1);
	});

	expect(flushed).toEqual(['notes']);
	expect(queued).toEqual(['InvalidateCacheTagsJob']);
});

test('the logger is replaced through its sink, not through testing.services', async () => {
	const { app, testing, onConstructed } = await fixture();

	await expect(
		app.boot({
			environment: testing,
			onConstructed,
			testing: { services: [valueService(CORE_LOGGER_TOKEN, console)] },
		}),
	).rejects.toThrow('logging.sink');
});

test('services cannot be replaced outside a selected test database', async () => {
	const { app, environment, testing, onConstructed } = await fixture();

	const replacement = { services: [valueService(GREETING, { text: 'Hi' })] };

	for (const selected of [
		environment,
		{ ...testing, APP_ENV: 'development' },
		{ ...testing, TEST_DATABASE_URL: '' },
	]) {
		await expect(
			app.boot({ environment: selected, onConstructed, testing: replacement }),
		).rejects.toThrow('Testing tools require a dedicated database');
	}
});

test.each([
	['the auth token of the application', AUTH, {}],
	['CORE_AUTH_TOKEN', CORE_AUTH_TOKEN, {}],
	['CORE_CONFIG_TOKEN', APPLICATION_SETTINGS, {}],
	['CORE_POLICY_REGISTRY_TOKEN', CORE_POLICY_REGISTRY_TOKEN, {}],
	['CORE_FAILED_JOB_REPLAYER_TOKEN', CORE_FAILED_JOB_REPLAYER_TOKEN, {}],
	[
		'CORE_TRACING_RUNTIME_TOKEN',
		CORE_TRACING_RUNTIME_TOKEN,
		{ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1' },
	],
])('a provider cannot take %s, which already has an owner', async (_label, token, extra) => {
	const { app, environment, onConstructed } = await fixture([
		valueService(token as ServiceToken<unknown>, {}),
	]);

	await expect(
		app.boot({ environment: { ...environment, ...extra }, onConstructed }),
	).rejects.toThrow(`Application service "${serviceTokenName(token)}" is already provided`);
});

test("a replaced APPLICATION_URL reaches an action's url and the application's", async () => {
	const { app, testing, onConstructed } = await fixture();

	const replaced = () => 'https://replaced.example.test/';

	const boot = await app.boot({
		mode: 'http',
		environment: testing,
		migrate: false,
		onConstructed,
		server: { port: 0, native: { hostname: '127.0.0.1' } },
		testing: { services: [valueService(APPLICATION_URL, replaced)] },
	});

	expect((await fetch(new URL('/api/v1/controller', boot.server?.url))).status).toBe(200);
	expect(seen.get('controller links')?.url).toBe(replaced);
	expect(boot.url).toBe(replaced);
});
