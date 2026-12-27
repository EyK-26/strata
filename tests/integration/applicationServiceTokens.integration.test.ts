import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RedisClient, SQL } from 'bun';

import { CORE_AUTH_TOKEN } from '#bootstrap/config';
import type { AppModule, ModuleServices } from '#bootstrap/contracts';
import { defineJob } from '#bootstrap/jobs';
import {
	defineDurableListener,
	defineEventListener,
	defineModelListener,
} from '#bootstrap/listeners';
import { type Context, defineRoutes, get } from '#bootstrap/routes';
import type { Application } from '#core/contracts/application';
import {
	CACHE_TOKEN,
	CORE_FAILED_JOB_REPLAYER_TOKEN,
	CORE_POLICY_REGISTRY_TOKEN,
	CORE_TRACING_RUNTIME_TOKEN,
	EVENTS_TOKEN,
	LOGGER_TOKEN,
	MAIL_TOKEN,
	NOTIFICATIONS_TOKEN,
	QUEUE_TOKEN,
	STORAGE_TOKEN,
} from '#core/contracts/serviceTokens';
import { service, type ServiceDeclaration, valueService } from '#core/contracts/services';
import { createServiceToken, type ServiceToken, serviceTokenName } from '#core/contracts/token';
import { defineModel, field } from '#core/database/modelAuthoring';
import type { MailSender } from '#core/mail/mailer';
import { Job, type JobContext, rateLimited, withoutOverlapping } from '#core/queue/job';
import { JOB_LOCK_TOKEN } from '#core/queue/jobMiddleware';
import { LocalStorageDriver } from '#core/storage/storage';
import { currentTenant, runWithTenant } from '#core/tenant/tenantContext';

import { composeApplication } from '../../src/bootstrap/application/compose';
import {
	ENVIRONMENT_TOKEN,
	OUTBOX_TOKEN,
	URL_TOKEN,
	WORKSPACES_TOKEN,
} from '../../src/bootstrap/applicationTokens';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
/**
 * Every framework service has one public token, an application service can depend on each, and
 * those tokens and the application's own resolve wherever the application runs code.
 */
import { APPLICATION_SETTINGS } from '../../src/bootstrap/config';
import { APPLICATION_INVOKE } from '../../src/bootstrap/moduleServices';
import { deferred } from '../fixtures/applicationOwnershipSupport';
import { createAccountTables } from '../helpers/definedApplication';
import { User } from '../helpers/definedUser';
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
	url: URL_TOKEN,
	mail: MAIL_TOKEN,
	cache: CACHE_TOKEN,
	storage: STORAGE_TOKEN,
	queue: QUEUE_TOKEN,
	events: EVENTS_TOKEN,
	logger: LOGGER_TOKEN,
	outbox: OUTBOX_TOKEN,
	notifications: NOTIFICATIONS_TOKEN,
	workspaces: WORKSPACES_TOKEN,
	invoke: APPLICATION_INVOKE,
	environment: ENVIRONMENT_TOKEN,
	own: GREETING,
};

/** The members of `services` that are the registered ones; `url` and `signedUrl` are made at each read. */
const MEMBERS = [
	'cache',
	'events',
	'logger',
	'mail',
	'notifications',
	'storage',
	'queue',
	'outbox',
	'workspaces',
] as const satisfies readonly (keyof ModuleServices & keyof typeof TOKENS)[];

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

const members = (services: ModuleServices): Resolved =>
	Object.fromEntries(MEMBERS.map((name) => [name, services[name]]));

const seen = new Map<string, Resolved>();

/** What a handler reads from the `services` it receives, by token and by name. */
function record(place: string, services: ModuleServices): void {
	seen.set(place, resolveAll(services.resolve));
	seen.set(`${place} getters`, members(services));
}

const DefinedProbe = defineJob({
	name: 'probe.defined',
	handle: (_payload: object, _context, services) => record('defined job', services),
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

const attempts: string[] = [];

const Gated = defineJob({
	name: 'probe.gated',
	middleware: [
		withoutOverlapping('probe', 1000),
		rateLimited({ key: 'probe', maxAttempts: 1, decaySeconds: 60 }),
	],
	handle: () => void attempts.push('handled'),
});

const held = { started: deferred(), release: deferred() };

const Held = defineJob({
	name: 'probe.held',
	middleware: [withoutOverlapping('held', 30_000)],
	async handle() {
		held.started.resolve();
		await held.release.promise;
		attempts.push('held');
	},
});

class Note extends defineModel({
	table: 'note',
	fields: { id: field.number(), body: field.string() },
}) {
	static $fillable = ['body'] as const;
	static $timestamps = false;
}

/** The workspace each service of a listener acted for, by listener. */
const workspaces: Record<string, Record<string, number | undefined>> = {};

/** What a listener does with its services, by the workspace they act for. */
async function useWorkspace(listener: string, services: ModuleServices): Promise<void> {
	workspaces[listener] = {};
	await services.cache.put(`probe:${listener}`, listener, 60_000);
	await services.mail.send({ to: 'a@example.test', subject: listener, body: '' });
	await services.storage.put(`probe/${listener}`, listener);
	await services.queue.dispatch(new DefinedProbe(), { listener });
}

const workspaceListeners = [
	defineModelListener(Note, 'created', (_row, _context, services) =>
		useWorkspace('model listener', services),
	),
	defineEventListener('probe.workspace', (_payload, _context, services) =>
		useWorkspace('event listener', services),
	),
	defineDurableListener({
		name: 'probe.workspace',
		event: 'probe.workspaced',
		handle: (_event, _context, services) => useWorkspace('durable listener', services),
	}),
];

class ProbeController {
	constructor(private readonly services: ModuleServices) {
		seen.set(
			'controller',
			resolveAll((token) => services.resolve(token)),
		);
	}

	index(context: Context) {
		seen.set('controller links', { url: context.url });

		seen.set('controller getters', members(this.services));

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
		probe: get('/controller', [ProbeController, 'index']),
	}),
};

interface FixtureOptions {
	readonly providers?: readonly ServiceDeclaration[];
	/** Partitions the cache and adds the listeners that record their workspace. */
	readonly workspaces?: boolean;
}

async function fixture({ providers = [], workspaces: partitioned = false }: FixtureOptions = {}) {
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

	let delivered: () => void = () => {};

	const delivery = new Promise<void>((resolve) => {
		delivered = resolve;
	});

	const app = composeApplication(
		{
			name: 'test',
			register: {
				models: [Note],
				providers: [
					everything,
					service(GREETING, { create: () => ({ text: 'Hello' }) }),
					...providers,
				],
				modules: [probeModule],
				jobs: [DefinedProbe, ClassProbe, Gated, Held],
				listeners: [
					...(partitioned ? workspaceListeners : []),
					defineEventListener('probe.event', (_payload, _context, services) =>
						record('event listener', services),
					),
					defineDurableListener({
						name: 'probe.durable',
						event: 'probe.published',
						handle: (_event, _context, services) => {
							record('durable listener', services);
							delivered();
						},
					}),
				],
			},
			cache: { tenantScoped: partitioned },
			tenants: { resolve: async (_database, id) => ({ id, slug: `workspace-${id}` }) },
			auth: defineAuth({ model: User, guards: ['api'], mfa: false }),
		},
		{ root },
	);

	const environment = {
		APP_ENV: 'development',
		APP_URL: 'http://localhost:3000',
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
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
	};
}

/** The services a controller reads by name are the registered ones. */
function sameGetters(actual: Resolved | undefined, expected: Resolved) {
	for (const name of MEMBERS) {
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
	await boot.context.container.resolve(EVENTS_TOKEN).dispatch('probe.event', {});

	for (const place of ['controller', 'defined job', 'class job', 'event listener']) {
		same(place);
	}

	for (const place of ['defined job', 'event listener']) {
		sameGetters(seen.get(`${place} getters`), expected);
	}

	// The invocation a service receives reaches the application's database.
	const invoke = boot.context.container.resolve(APPLICATION_INVOKE);

	await invoke({ kind: 'command', actor: { kind: 'system', policy: 'probe' } }, ({ database }) =>
		database.transaction((tx) =>
			boot.context.container
				.resolve(OUTBOX_TOKEN)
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
	sameGetters(seen.get('durable listener getters'), worker.context.container.resolve(EVERYTHING));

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

test('every listener acts for the workspace of what it listens to', async () => {
	const {
		app,
		testing: environment,
		onConstructed,
	} = await fixture({
		workspaces: true,
	});

	const acted = (service: string) => {
		const listener = seenBy.at(-1) ?? '';

		Object.assign(workspaces[listener] ?? {}, { [service]: currentTenant()?.id });
	};

	const seenBy: string[] = [];

	const disk = new LocalStorageDriver(await mkdtemp(join(tmpdir(), 'strata-workspaces-')));

	disk.put = async (key) => {
		seenBy.push(key.replace(/^.*probe\//, ''));
		acted('storage');

		return key;
	};

	const boot = await app.boot({
		mode: 'outbox-worker',
		environment,
		onConstructed,
		testing: {
			services: [
				valueService(MAIL_TOKEN, {
					send: async ({ subject }) => {
						seenBy.push(subject);
						acted('mail');
					},
				}),
				// A job is signed for the workspace that is current at its dispatch.
				valueService(QUEUE_TOKEN, {
					dispatch: async (_job, payload) => {
						seenBy.push(String(Reflect.get(payload, 'listener')));
						acted('queue');
					},
				}),
			],
			storage: disk,
		},
	});

	const workspace = { id: 7, slug: 'workspace-7' };

	const actor = { kind: 'system', policy: 'probe' } as const;

	// The commit is outside the workspace, as that of a request with row-level security is.
	await boot.invoke({ kind: 'command', actor }, ({ database }) =>
		database.transaction(async (tx) => {
			await runWithTenant(workspace, () => tx.model(Note).create({ body: 'x' }));
		}),
	);
	await boot.invoke({ kind: 'command', actor, tenant: { id: workspace.id } }, ({ database }) =>
		database.transaction((tx) =>
			boot.outbox.publish(tx, 'probe.workspaced', {}, { tenantId: workspace.id }),
		),
	);
	await runWithTenant(workspace, () =>
		boot.context.container.resolve(EVENTS_TOKEN).dispatch('probe.workspace', {}),
	);
	const polling = boot.outboxWorker.start();

	for (let i = 0; i < 300 && !workspaces['durable listener']?.queue; i++) {
		await Bun.sleep(10);
	}

	await boot.outboxWorker.stop();
	await polling;

	const cache = boot.context.container.resolve(CACHE_TOKEN);

	for (const listener of ['model listener', 'event listener', 'durable listener']) {
		const cached = await runWithTenant(workspace, () => cache.get(`probe:${listener}`));

		expect<unknown>({ listener, cached, ...workspaces[listener] }).toEqual({
			listener,
			cached: listener,
			mail: 7,
			storage: 7,
			queue: 7,
		});
	}
});

test('job middleware locks and counts in the stores of the application', async () => {
	const { app, environment, onConstructed } = await fixture();

	// A refused attempt is recorded as a failed job.
	const sql = new SQL(environment.DATABASE_URL);

	await sql.unsafe(
		'CREATE TABLE failed_job(id BIGSERIAL PRIMARY KEY, job_name VARCHAR(255) NOT NULL, job_id TEXT NOT NULL, handoff TEXT, delivery_key TEXT UNIQUE, payload JSONB NOT NULL, exception TEXT NOT NULL, failed_at TIMESTAMPTZ NOT NULL DEFAULT NOW())',
	);
	const boot = await app.boot({ environment, onConstructed });

	attempts.length = 0;
	await boot.queue.dispatch(new Gated(), {});
	await boot.queue.dispatch(new Gated(), {});
	const failed = await sql.unsafe('SELECT exception FROM failed_job');

	await sql.close();
	expect(attempts).toEqual(['handled']);
	expect(failed).toEqual([{ exception: expect.stringContaining('quota') }]);
});

test('two applications on one Redis count their job quotas apart', async () => {
	const { app, environment, onConstructed } = await fixture();

	attempts.length = 0;

	for (const application of ['first', 'second']) {
		const boot = await app.boot({
			environment: {
				...environment,
				REDIS_URL: process.env.REDIS_URL,
				APP_KEY_PREFIX: `${application}-${crypto.randomUUID()}`,
			},
			onConstructed,
		});

		await boot.queue.dispatch(new Gated(), {});
	}

	expect(attempts).toEqual(['handled', 'handled']);
});

test('an application that stops keeps the locks of its running jobs until they end', async () => {
	const { app, environment, onConstructed } = await fixture();

	const prefix = `stopping-${crypto.randomUUID()}`;

	const redis = new RedisClient(process.env.REDIS_URL);

	const locks = () => redis.send('KEYS', [`${prefix}:job-lock:*`]);

	attempts.length = 0;

	try {
		const boot = await app.boot({
			environment: { ...environment, REDIS_URL: process.env.REDIS_URL, APP_KEY_PREFIX: prefix },
			onConstructed,
		});

		const running = boot.queue.dispatch(new Held(), {});

		await held.started.promise;
		const stopping = boot.application.stop({ reason: 'TEST_DONE' });

		// Time for the shutdown to go as far as it can while the job runs.
		await Bun.sleep(50);
		expect(await locks()).toHaveLength(1);
		expect(attempts).toEqual([]);
		held.release.resolve();
		expect((await stopping).successful).toBe(true);
		await running;
		expect(attempts).toEqual(['held']);
		expect(await locks()).toEqual([]);
	} finally {
		held.release.resolve();
		redis.close();
	}
});

test('QUEUE_COMMAND_TIMEOUT_MS limits the Redis calls of the job lock', async () => {
	const { app, environment, onConstructed } = await fixture();

	// Accepts connections and never answers.
	const silent = Bun.listen({
		hostname: '127.0.0.1',
		port: 0,
		socket: { data() {} },
	});

	try {
		const boot = await app.boot({
			environment: {
				...environment,
				REDIS_URL: `redis://127.0.0.1:${silent.port}`,
				QUEUE_COMMAND_TIMEOUT_MS: '50',
			},
			onConstructed,
		});

		const started = performance.now();

		await expect(
			boot.services.resolve(JOB_LOCK_TOKEN).lock('probe', 1000, async () => {}),
		).rejects.toThrow('Redis job lock command deadline exceeded.');
		// The default limit is 5000 ms.
		expect(performance.now() - started).toBeLessThan(4000);
	} finally {
		silent.stop(true);
	}
});

test('a test replaces a service by its token, and an unknown token is refused', async () => {
	const { app, testing: test, onConstructed } = await fixture();

	const sent = Promise.withResolvers<string>();

	const mail: MailSender = { send: async ({ to }) => sent.resolve(to) };

	const owner = new SQL(test.DATABASE_URL);

	await createAccountTables(owner);
	await owner.close();

	const boot = await app.boot({
		mode: 'http',
		server: { port: 0, native: { hostname: '127.0.0.1' } },
		environment: test,
		onConstructed,
		testing: {
			services: [valueService(MAIL_TOKEN, mail), valueService(GREETING, { text: 'Hi' })],
		},
	});

	const { container } = boot.context;

	expect(container.resolve(MAIL_TOKEN)).toBe(mail);
	expect(container.resolve(EVERYTHING).mail).toBe(mail);
	expect(container.resolve(EVERYTHING).own).toEqual({ text: 'Hi' });
	// Account mail is sent through the replacement too.
	const email = 'account@example.test';

	await boot.invoke({ kind: 'command' }, ({ database }) =>
		database.execute({
			text: "INSERT INTO users (name, email, email_lookup, password, email_verified_at, tenant_id) VALUES ('Account', $1, $1, 'unused', NOW(), 1)",
			params: [email],
		}),
	);
	await fetch(new URL('/api/v1/auth/forgot-password', boot.server.url), {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ email }),
	});
	expect(await sent.promise).toBe(email);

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
				valueService(CACHE_TOKEN, cache as never),
				valueService(QUEUE_TOKEN, queue as never),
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
			testing: { services: [valueService(LOGGER_TOKEN, console)] },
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
	const { app, environment, onConstructed } = await fixture({
		providers: [valueService(token as ServiceToken<unknown>, {})],
	});

	await expect(
		app.boot({ environment: { ...environment, ...extra }, onConstructed }),
	).rejects.toThrow(`${serviceTokenName(token)} is registered twice`);
});

test("a replaced URL_TOKEN reaches an action's url and the application's", async () => {
	const { app, testing, onConstructed } = await fixture();

	const replaced = () => 'https://replaced.example.test/';

	const boot = await app.boot({
		mode: 'http',
		environment: testing,
		migrate: false,
		onConstructed,
		server: { port: 0, native: { hostname: '127.0.0.1' } },
		testing: { services: [valueService(URL_TOKEN, replaced)] },
	});

	expect((await fetch(new URL('/api/v1/controller', boot.server?.url))).status).toBe(200);
	expect(seen.get('controller links')?.url).toBe(replaced);
	expect(boot.url).toBe(replaced);
});
