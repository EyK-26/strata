import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { ok } from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { REDIS_URL_CONFIG_KEY } from '@getstrata/bootstrap/config';
import type { AppModule, ModuleServices } from '@getstrata/bootstrap/contracts';
import { defineModelListener } from '@getstrata/bootstrap/discoverListeners';
import { HEALTH_PROBES_TOKEN } from '@getstrata/bootstrap/health';
import { createHttpKernel } from '@getstrata/bootstrap/httpKernel';
import type { BusinessRequestPorts } from '@getstrata/bootstrap/persistenceContracts';
import { createViewProvider } from '@getstrata/bootstrap/viewProvider';
import { ADMIN_ABILITIES, MEMBER_ABILITIES } from '@getstrata/core/auth/abilityCatalog';
import { Policy, policyResource } from '@getstrata/core/auth/policy';
import { EnvValidationError } from '@getstrata/core/config/envSchema';
import type { Application } from '@getstrata/core/contracts/application';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '@getstrata/core/contracts/executionOwnership';
import {
	CORE_FAILED_JOB_REPLAYER_TOKEN,
	CORE_PUBLIC_TENANCY_TOKEN,
	CORE_QUEUE_TOKEN,
} from '@getstrata/core/contracts/serviceTokens';
import {
	aliasService,
	resourceService,
	service,
	valueService,
} from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { createFieldEncryptionRotationMigration } from '@getstrata/core/crypto/fieldEncryptionRotation';
import { defineModel, field } from '@getstrata/core/database/model';
import { BadRequestError } from '@getstrata/core/errors/http';
import type { SqlOutbox } from '@getstrata/core/events/outbox';
import { currentRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { appLogger } from '@getstrata/core/logging/logger';
import {
	type ApplicationQueue,
	Job,
	type JobContext,
	type QueueDispatcher,
} from '@getstrata/core/queue';
import { createSystemQueueServices } from '@getstrata/core/queue/createAppQueue';
import { defineJob } from '@getstrata/core/queue/job';
import { QUEUE_JOB_REGISTRY_TOKEN } from '@getstrata/core/queue/jobRegistry';
import { createJobFlowMigration, JobFlows } from '@getstrata/core/queue/publicQueue';
import { createQueueHandoff } from '@getstrata/core/queue/queueHandoff';
import type { FailedJobRecord } from '@getstrata/core/queue/types';
import { defineProvider } from '@getstrata/core/runtime/application';
import { createScimTokenResolver } from '@getstrata/core/security/scimTenantTokens';
import { ensurePostgresAppRole } from '@getstrata/core/tenant/enableTenantRls';
import type { PublicTenancyOptions } from '@getstrata/core/tenant/publicTenantHost';
import { currentTenant, type TenantContext } from '@getstrata/core/tenant/tenantContext';
import {
	CORE_VIEW_RENDERER_TOKEN,
	CORE_VIEW_TOKEN,
	CORE_WEB_ERROR_VIEW_TOKEN,
} from '@getstrata/core/view/tokens';
import { RedisClient, SQL } from 'bun';

import { queueRetryCommand } from '../../packages/strata-cli/src/queueFailed';
import {
	type AppDefinition,
	APPLICATION_OUTBOX,
	type ApplicationAuthServices,
	type BootstrapOptions,
	buildApplicationRoutes,
	defineApp,
	type PublicTenancyFactory,
} from '../../src/bootstrap/application';
import type { ApplicationAuthOptions } from '../../src/bootstrap/application';
import { APPLICATION_QUEUE } from '../../src/bootstrap/application/services';
import {
	createAccountServices,
	createGuestServices,
	defineAccountDirectory,
	defineAuth,
} from '../../src/bootstrap/auth/accounts';
import { bounded } from '../fixtures/applicationOwnershipSupport';
import { defined } from '../helpers/defined';
import { startFakeRedisServer } from '../helpers/fakeRedisServer';
import { waitForHealthDegradation } from '../helpers/healthProbeExpiry';
import { redisTest } from '../helpers/infrastructure';
import {
	createIsolatedPostgres,
	isolatedConnection,
	type IsolatedPostgres,
	UNOPENED_POSTGRES,
} from '../helpers/isolatedPostgres';
import { createOperationsRole } from '../helpers/operationsRole';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { captureConsole } from '../unit/cli/helpers';

const roots: string[] = [];

const owners: Application[] = [];

const databases: IsolatedPostgres[] = [];

const connections: SQL[] = [];

const operationsRoles: Awaited<ReturnType<typeof createOperationsRole>>[] = [];

const runtimeRoles = new Map<string, string>();

const tenancyConnections = new WeakMap<
	IsolatedPostgres,
	{
		connection: ReturnType<typeof isolatedConnection>;
		operationsUrl: string;
		role: string;
	}
>();

async function restrictedRuntime(database: IsolatedPostgres) {
	const role = `qrun_${crypto.randomUUID().replaceAll('-', '')}`;

	const password = crypto.randomUUID();

	const control = new URL(database.url);

	control.pathname = '/postgres';
	runtimeRoles.set(role, control.href);
	await ensurePostgresAppRole(connect(database), { database: database.name, role, password });
	const url = new URL(database.url);

	url.username = role;
	url.password = password;

	return { role, connection: { ...isolatedConnection(database), url: url.href } };
}

async function rlsConfiguration(database: IsolatedPostgres) {
	const cached = tenancyConnections.get(database);

	if (cached) {
		return cached;
	}

	const runtime = await restrictedRuntime(database);

	const operations = await createOperationsRole(database.url);

	operationsRoles.push(operations);
	const configuration = { ...runtime, operationsUrl: operations.url };

	tenancyConnections.set(database, configuration);

	return configuration;
}

const original = { ...process.env };

/** Values every production boot needs so the checks under test are reached. */
const PRODUCTION_BASELINE = {
	TOKEN_HASH_PEPPER: 'p'.repeat(32),
	MAIL_DRIVER: 'smtp',
	MAIL_HOST: 'smtp.example.test',
	MAIL_FROM: 'noreply@example.test',
	// The fixture applications have no MFA; MFA is on unless this says otherwise.
	FEATURE_MFA: 'false',
} as const;

/** A connection string for a database that is never opened: only configuration reads it. */
function unopenedUrl(name: string): string {
	return `postgres://strata@127.0.0.1:1/${name}`;
}

/** A PostgreSQL database that exists for one test and is dropped after its applications stop. */
async function provision(label = 'b5_define_app'): Promise<IsolatedPostgres> {
	const database = await createIsolatedPostgres(label);

	databases.push(database);

	return database;
}

/** A connection to the database, independent of any application pool, closed after the test. */
function connect(database: IsolatedPostgres): SQL {
	const connection = new SQL({ url: database.url, database: database.name, max: 1 });

	connections.push(connection);

	return connection;
}

afterEach(async () => {
	for (const owner of owners.splice(0)) {
		await owner.stop({ reason: 'TEST_DONE' });
	}

	for (const connection of connections.splice(0)) {
		await connection.close();
	}

	for (const database of databases.splice(0)) {
		await database.drop();
	}

	for (const role of operationsRoles.splice(0)) {
		await role.drop();
	}

	for (const [role, url] of runtimeRoles) {
		const control = new SQL({ url, max: 1 });

		try {
			await control.unsafe(`DROP ROLE IF EXISTS ${role}`);
			runtimeRoles.delete(role);
		} finally {
			await control.close();
		}
	}

	for (const root of roots.splice(0)) {
		await rm(root, { recursive: true, force: true });
	}

	for (const key of Object.keys(process.env)) {
		if (!(key in original)) {
			delete process.env[key];
		}
	}

	Object.assign(process.env, original);
});
/** The application owns `database`, a real and empty PostgreSQL database: boot connects to it. */
async function fixture(overrides: Partial<AppDefinition<ApplicationAuthServices>> = {}) {
	const database = await provision();

	const rls = overrides.tenancy === 'rls' ? await rlsConfiguration(database) : undefined;

	const root = await mkdtemp(join(tmpdir(), 'strata-app-definition-'));

	roots.push(root);
	for (const key of [
		'APP_DATABASE_URL',
		'DATABASE_URL',
		'MIGRATION_DATABASE_URL',
		'OPERATIONS_DATABASE_URL',
		'RLS_TEST_DATABASE_URL',
		'FRONTEND_MODE',
		'TENANCY_DRIVER',
		'REDIS_URL',
	]) {
		delete process.env[key];
	}

	Object.assign(process.env, {
		APP_ENV: 'development',
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		SESSION_SECRET: 'test-application-secret-of-sufficient-length',
		SIGNED_URL_SECRET: 'test-application-signed-secret-of-sufficient-length',
		APP_URL: 'http://localhost:3000',
	});
	const definition: AppDefinition<ApplicationAuthServices> = {
		root,
		database: () => rls?.connection ?? isolatedConnection(database),
		models: [],

		migrate: async () => {},
		outbox: { listeners: [] },
		tenancy: 'none',
		frontend: 'api',
		defaults: {
			DATABASE_URL: rls?.connection.url ?? database.url,
			...(rls ? { OPERATIONS_DATABASE_URL: rls.operationsUrl } : {}),
		},
		auth: {
			token: createServiceToken<ApplicationAuthServices>('test.auth'),
			create: ({ environment }) => ({
				metadata: () => ({
					authenticate: async () =>
						({ status: 'absent', user: null, credentialSource: null }) as const,
					memberships: async () => [],
					userTenantId: async () => 1,
					tenant: async () => null,
				}),
				config: {
					signatureSecret: 'test-secret',
					scimTenantForToken:
						environment.FEATURE_SCIM === 'true' ? createScimTokenResolver(environment) : undefined,
					sessionCookie: { cookieName: 'test_session', production: false },
					passwordConfirmation: {
						secret: 'test-secret',
						cookieName: 'test_confirm',
						ttlSeconds: 60,
					},
				},
			}),
		},
		...overrides,
	};

	return { root, definition, app: defineApp(definition), database };
}

/** Creates the outbox tables in the database, through the migration database the CLI uses. */
async function createOutboxTables(database: IsolatedPostgres, rls = false) {
	const { withMigrationDatabase } = await import('../../src/bootstrap/databaseCommands');

	const { createOutboxMigration } = await import('@getstrata/core/events/outbox');

	await withMigrationDatabase(
		isolatedConnection(database),
		(db) => createOutboxMigration('test', { rls }).up(db),
		{ environment: { MIGRATION_DATABASE_URL: database.url }, grantRuntimePrivileges: false },
	);
}

test('application captures configuration before asynchronous provisioning and honors its module directory', async () => {
	const { root, definition, database } = await fixture();

	await mkdir(join(root, 'domain/probe'), { recursive: true });
	await writeFile(
		join(root, 'domain/probe/index.ts'),
		'export default {name:"probe",webRoutes:()=>({"/document":()=>new Response("document")}),routes:()=>({"/probe":()=>new Response("probe")})};',
	);
	let snapshot: Readonly<Record<string, string | undefined>> | undefined;

	let selected: Readonly<Record<string, string | undefined>> | undefined;

	const { bootstrapApp } = defineApp({
		...definition,
		frontend: 'react',
		modulesDirectory: 'domain',
		defaults: { ...definition.defaults, FRONTEND_MODE: 'react' },
		renderPage: (page) => `<main>${page}</main>`,
		ensureDatabase: async (options) => {
			snapshot = options.environment;
			process.env.FRONTEND_MODE = 'api';
			process.env.DATABASE_URL = 'wrong';
		},
		migrate: async (env) => {
			expect(env).toBe(snapshot);
		},
		database: (env) => {
			selected = env;

			return definition.database(env);
		},
	});

	const boot = await bootstrapApp({
		migrate: true,
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	expect(selected).toBe(snapshot);
	expect(Object.isFrozen(snapshot)).toBe(true);
	expect(boot.config.databaseUrl).toBe(database.url);
	// The native HTTP transport owns /assets independently of application routes.
	expect(Object.keys(boot.routes).sort()).toEqual([
		'/document',
		'/health',
		'/live',
		'/probe',
		'/ready',
	]);
	expect(Object.keys(boot.queue)).toEqual(['dispatch']);
	// The sync driver has no job IDs, deadlines or cancellation, so that capability is absent.
	expect(boot.queueCapabilities.dispatcher).toBe(boot.queue);
	expect(boot.queueCapabilities.controller).toBeUndefined();
	expect(Object.keys(boot.queueCapabilities.failedJobs ?? {})).toEqual(['retryFailedJob']);
	expect(
		(
			await boot.invoke(
				{ kind: 'command', actor: { kind: 'system', policy: 'test' } },
				async ({ database }) =>
					database.execute<{ value: number }>({ text: 'SELECT 7 AS value', params: [] }),
			)
		)[0]?.value,
	).toBe(7);
	expect((await boot.application.stop({ reason: 'TEST_DONE' })).successful).toBe(true);
});

test.each([
	['keeps automatic invalidation by default', {}, 'fresh'],
	['allows application-owned invalidation', { automaticModelCacheInvalidation: false }, 'cached'],
] as const)('defineApp %s', async (_label, choices, expected) => {
	class Note extends defineModel({
		table: 'note',
		fields: { id: field.number(), body: field.string() },
	}) {
		static $fillable = ['body'] as const;
		static $timestamps = false;
	}

	let explicitEffects = 0;

	const listener = defineModelListener(Note, 'created', () => {
		explicitEffects++;
	});

	const { app, database } = await fixture({ models: [Note], ...choices });

	await connect(database).unsafe('CREATE TABLE note (id SERIAL PRIMARY KEY, body TEXT NOT NULL)');
	const boot = await app.createApp({
		services: listener.services,
		persistence: { modelEffects: listener.modelEffects },
		onConstructed(owner) {
			owners.push(owner);
		},
	});

	const cache = boot.context.dependencies.cache.tags('notes');

	expect(await cache.remember('recent', async () => 'cached', 60_000)).toBe('cached');
	await boot.invoke(
		{ kind: 'command', actor: { kind: 'system', policy: 'test.cache-invalidation' } },
		({ database }) =>
			database.transaction((selected) => selected.model(Note).create({ body: 'test' })),
	);
	expect(explicitEffects).toBe(1);
	expect(await cache.remember('recent', async () => 'fresh', 60_000)).toBe(expected);
});

// The shape of migrations 0008, 0038, 0039 and 0041.
const failedJobSchema =
	'CREATE TABLE failed_job(id BIGSERIAL PRIMARY KEY,job_name VARCHAR(255) NOT NULL,job_id TEXT,handoff TEXT,delivery_key TEXT UNIQUE,payload JSONB NOT NULL,exception TEXT NOT NULL,failed_at TIMESTAMPTZ NOT NULL DEFAULT NOW())';

test.each([false, true])(
	'defineApp inline retry preserves original recovery state (fails: %s)',
	async (fails) => {
		const received: string[] = [];

		class RetryJob extends Job {
			static override readonly jobName = 'define-app.retry';
			override readonly maxAttempts = 1;

			async handle(_payload: object, context?: JobContext) {
				ok(context);
				received.push(context.jobId);

				if (fails) {
					throw new Error('retried handler failed');
				}
			}
		}

		const { app, database } = await fixture({
			routes: (dependencies) => ({
				'/dispatch': createHttpKernel(dependencies).route(
					async () => {
						await dependencies.container.resolve(CORE_QUEUE_TOKEN).dispatch(new RetryJob(), {});

						return new Response('accepted');
					},
					{ auth: 'public-read', allowAnonymous: true },
				),
			}),
			createContextProviders: () => [
				{
					name: 'fixture.retry',
					register({ container }) {
						container
							.resolve(QUEUE_JOB_REGISTRY_TOKEN)
							.register(RetryJob.jobName, () => new RetryJob());
					},
				},
			],
		});

		const native = connect(database);

		await native.unsafe(failedJobSchema);

		const http = await app.createAppServer({
			migrate: false,
			server: { port: 0, native: { hostname: '127.0.0.1' } },
			onConstructed(owner) {
				owners.push(owner);
			},
		});

		expect(Object.keys(http.queue)).toEqual(['dispatch']);
		expect(http.queueCapabilities.controller).toBeUndefined();
		ok(http.server);
		const response = await fetch(new URL('/dispatch', http.server.url));

		expect(response.status).toBe(200);
		expect(await response.text()).toBe('accepted');
		expect(received).toHaveLength(1);
		const httpFailures = await native.unsafe('SELECT exception FROM failed_job');

		expect(httpFailures).toEqual(
			fails ? [{ exception: expect.stringContaining('retried handler failed') }] : [],
		);
		await native.unsafe('DELETE FROM failed_job');
		received.length = 0;

		const boot = await app.bootstrapApp({
			migrate: false,
			mode: 'command',
			onConstructed(owner) {
				owners.push(owner);
			},
		});

		const failed = await boot.queueServices.recordFailure({
			jobName: RetryJob.jobName,
			jobId: 'original-identity',
			payload: {},
			exception: 'fixture failure',
		});

		expect(Object.keys(boot.context.container.resolve(CORE_QUEUE_TOKEN))).toEqual(['dispatch']);
		await queueRetryCommand(String(failed.id), () => boot);
		expect(received).toEqual(['original-identity']);

		if (fails) {
			expect(
				await native.unsafe('SELECT id::text AS id, job_id, exception FROM failed_job'),
			).toEqual([
				{
					id: String(failed.id),
					job_id: 'original-identity',
					exception: expect.stringContaining('retried handler failed'),
				},
			]);
		} else {
			expect(await native.unsafe('SELECT id::int AS id FROM failed_job')).toEqual([]);
		}
	},
);

test.each(['replay', 'dispatch-only'] as const)(
	'defineApp queue retry uses the effective %s queue',
	async (replacementKind) => {
		const dispatch = mock(async () => {});

		const replay = mock(async (_job: Job, record: FailedJobRecord) => {
			expect(record).toMatchObject({ job_id: jobId, payload, handoff });

			return true;
		});

		const replacement: QueueDispatcher = { dispatch };

		// The framework queue runs a job inline; a retry through the replacement never does.
		let ranInline = 0;

		class RetryJob extends Job {
			static override readonly jobName = 'define-app.retry-replacement';

			async handle() {
				ranInline++;
			}
		}

		const { app, database } = await fixture({
			createContextProviders: () => [
				{
					name: 'fixture.replacement-queue',
					register({ container }) {
						container.set(CORE_QUEUE_TOKEN, replacement);

						if (replacementKind === 'replay') {
							container.set(CORE_FAILED_JOB_REPLAYER_TOKEN, { retryFailedJob: replay });
						}

						container
							.resolve(QUEUE_JOB_REGISTRY_TOKEN)
							.register(RetryJob.jobName, () => new RetryJob());
					},
				},
			],
		});

		const native = connect(database);

		await native.unsafe(failedJobSchema);

		const boot = await app.bootstrapApp({
			migrate: false,
			mode: 'command',
			onConstructed(owner) {
				owners.push(owner);
			},
		});

		const jobId = 'original-identity';

		const payload = { orderId: 42 };

		const signer = createQueueHandoff({ key: new Uint8Array(32).fill(1), audience: 'fixture' });

		const handoff = signer.seal(RetryJob.jobName, payload, {
			actor: { kind: 'system', policy: 'fixture.retry' },
		});

		const queueServices = createSystemQueueServices(boot.invoke, {
			handoff: signer,
			systemJobs: [RetryJob.jobName],
		});

		const failed = await queueServices.recordFailure({
			jobName: RetryJob.jobName,
			jobId,
			payload,
			...(replacementKind === 'replay' ? { handoff } : {}),
			exception: 'fixture failure',
		});

		const retry = queueRetryCommand(String(failed.id), () => ({ ...boot, queueServices }));

		expect(boot.queue).toBe(replacement);

		if (replacementKind === 'replay') {
			await retry;
			expect(replay).toHaveBeenCalledTimes(1);
			expect(replay).toHaveBeenCalledWith(expect.any(RetryJob), expect.anything());
			expect(await native.unsafe('SELECT id::int AS id FROM failed_job')).toEqual([]);
		} else {
			// A replacement without its own replayer never falls back to the framework queue's.
			expect(boot.queueCapabilities.failedJobs).toBeUndefined();
			await expect(retry).rejects.toThrow(
				`queue:retry cannot replay failed job #${failed.id}: the configured queue does not replay failed jobs.`,
			);
			// PostgreSQL returns BIGSERIAL ids as strings, whatever the recording type says.
			expect(await native.unsafe('SELECT id::text AS id, job_id FROM failed_job')).toEqual([
				{ id: String(failed.id), job_id: jobId },
			]);
		}

		expect(dispatch).not.toHaveBeenCalled();
		expect(ranInline).toBe(0);
	},
);

test('invalid deployment choices fail before provisioning', async () => {
	let provisions = 0;

	const { app } = await fixture({
		ensureDatabase: async () => {
			provisions++;
		},
	});

	process.env.TENANCY_DRIVER = 'rls';
	await expect(app.createApp()).rejects.toThrow(
		new TypeError('TENANCY_DRIVER="rls" does not match the application\'s schema tenancy "none".'),
	);
	// A value that is not a short name is never repeated.
	process.env.TENANCY_DRIVER = 'postgres://admin:hunter2@db/app';
	await expect(app.createApp()).rejects.toThrow(
		new TypeError('TENANCY_DRIVER does not match the application\'s schema tenancy "none".'),
	);
	delete process.env.TENANCY_DRIVER;
	process.env.FRONTEND_MODE = 'unsupported';
	await expect(app.createApp()).rejects.toThrow('FRONTEND_MODE');
	expect(provisions).toBe(0);
});

test('explicit boot environments isolate concurrent apps and discard later input changes', async () => {
	// Provisioned first: the fixture clears the database variables the administrator connection reads.
	const owned = {
		first: await provision('b5_boot_first'),
		second: await provision('b5_boot_second'),
	};

	const { definition } = await fixture();

	process.env.APP_ENV = 'production';
	process.env.APP_DATABASE_URL = unopenedUrl('ambient');
	process.env.MIGRATION_DATABASE_URL = unopenedUrl('ambient_migration');
	process.env.AUTH_DEV_HEADERS = 'true';
	const snapshots: Readonly<Record<string, string | undefined>>[] = [];

	const app = defineApp({
		...definition,
		defaults: {
			...definition.defaults,
			MIGRATION_DATABASE_URL: unopenedUrl('development_migration'),
		},
		ensureDatabase({ environment }) {
			ok(environment);
			snapshots.push(environment);

			return Promise.resolve();
		},
		database: (env) => {
			const databaseUrl = env.DATABASE_URL ?? '';

			ok(/^postgres(ql)?:\/\//.test(databaseUrl));

			return { url: databaseUrl, max: 2 };
		},
		routes: (dependencies) => ({
			'/owner': createHttpKernel(dependencies).route(
				async (_request, { database }) => {
					const rows = await database.execute<{ name: string }>({
						text: 'SELECT name FROM boot_owner',
						params: [],
					});

					return Response.json(rows[0]);
				},
				{ auth: 'public-read', allowAnonymous: true },
			),
		}),
	});

	for (const [name, database] of Object.entries(owned)) {
		const native = connect(database);

		await native.unsafe('CREATE TABLE boot_owner (name TEXT NOT NULL)');
		await native.unsafe('INSERT INTO boot_owner VALUES ($1)', [name]);
	}

	// The HTTP kernel also uses this Redis connection for admission.
	const redis = original.REDIS_URL ?? 'redis://127.0.0.1:6379';

	const firstRedis = new URL('/1', redis).href;

	const secondRedis = new URL('/2', redis).href;

	const first = {
		APP_ENV: 'test',
		APP_URL: 'http://first.example.test',
		DATABASE_URL: owned.first.url,
		REDIS_URL: firstRedis,
	};

	const second = {
		APP_ENV: 'test',
		APP_URL: 'http://second.example.test',
		DATABASE_URL: owned.second.url,
		REDIS_URL: secondRedis,
	};

	const start = (environment: NonNullable<BootstrapOptions['environment']>) =>
		app.createAppServer({
			environment,
			migrate: false,
			server: { port: 0, native: { hostname: '127.0.0.1' } },
			onConstructed(owner) {
				owners.push(owner);
			},
		});

	const opening = [start(first), start(second)] as const;

	first.APP_URL = 'http://mutated.example.test';
	first.DATABASE_URL = second.DATABASE_URL;
	first.REDIS_URL = second.REDIS_URL;
	process.env.APP_URL = 'https://ambient.example.test';
	const [a, b] = await Promise.all(opening);

	ok(a.server);
	ok(b.server);
	expect(a.config.appUrl).toBe('http://first.example.test');
	expect(b.config.appUrl).toBe('http://second.example.test');
	expect(a.context.config.get(REDIS_URL_CONFIG_KEY)).toBe(firstRedis);
	expect(b.context.config.get(REDIS_URL_CONFIG_KEY)).toBe(secondRedis);

	for (const snapshot of snapshots) {
		expect(Object.isFrozen(snapshot)).toBe(true);
		expect(snapshot.APP_DATABASE_URL).toBeUndefined();
		expect(snapshot.MIGRATION_DATABASE_URL).toBeUndefined();
		expect(snapshot.AUTH_DEV_HEADERS).toBeUndefined();
	}

	expect(snapshots).toHaveLength(2);
	expect(await (await fetch(new URL('/owner', a.server.url))).json()).toEqual({ name: 'first' });
	expect(await (await fetch(new URL('/owner', b.server.url))).json()).toEqual({ name: 'second' });
});

test('every invalid variable is reported together before secrets, provisioning or migrations', async () => {
	const reached: string[] = [];

	const {
		app: { bootstrapApp },
	} = await fixture({
		defaults: { DATABASE_URL: UNOPENED_POSTGRES.url, FRONTEND_MODE: 'htmx' },
		createPublicTenancy: () => {
			reached.push('tenancy');

			return undefined;
		},
		ensureDatabase: async () => {
			reached.push('provision');
		},
		migrate: async () => {
			reached.push('migrate');
		},
	});

	const failure = await bootstrapApp({
		environment: {
			APP_ENV: 'production',
			DATABASE_URL: UNOPENED_POSTGRES.url,
			QUEUE_DRIVER: 'Redis',
			AUTH_DEV_HEADERS: '1',
			PORT: 'abc',
			RATE_LIMIT_PER_MINUTE: '12O',
		},
		migrate: true,
		onConstructed: (owner) => {
			owners.push(owner);
		},
	}).catch((error: unknown) => error);

	expect(failure).toBeInstanceOf(EnvValidationError);
	// Production secrets are missing too, but the environment is reported first and whole.
	expect(failure instanceof EnvValidationError && failure.issues.map(({ name }) => name)).toEqual([
		'PORT',
		'FRONTEND_MODE',
		'AUTH_DEV_HEADERS',
		'QUEUE_DRIVER',
		'RATE_LIMIT_PER_MINUTE',
	]);
	expect(String(failure)).toContain('FRONTEND_MODE="htmx": expected one of api, react');
	expect(reached).toEqual([]);
	expect(owners).toEqual([]);
});

test('a padded application default is validated as written, not trimmed into a valid value', async () => {
	const {
		app: { bootstrapApp },
	} = await fixture({
		defaults: { DATABASE_URL: UNOPENED_POSTGRES.url, FRONTEND_MODE: ' react ' },
	});

	const failure = await bootstrapApp({
		environment: { ...process.env, DATABASE_URL: UNOPENED_POSTGRES.url, FRONTEND_MODE: '' },
		migrate: false,
		onConstructed: (owner) => {
			owners.push(owner);
		},
	}).catch((error: unknown) => error);

	expect(String(failure)).toContain('FRONTEND_MODE=" react ": expected one of api');
	expect(owners).toEqual([]);
});

test('a blank or undefined variable falls back to the application default, and config reports what the stores use', async () => {
	const {
		app: { bootstrapApp },
	} = await fixture({
		defaults: {
			DATABASE_URL: UNOPENED_POSTGRES.url,
			CACHE_TTL_MS: '5000',
			CACHE_MAX_ENTRIES: '7',
			QUEUE_DRIVER: 'redis',
			REDIS_URL: 'redis://127.0.0.1:1',
		},
	});

	const boot = await bootstrapApp({
		environment: {
			...process.env,
			DATABASE_URL: UNOPENED_POSTGRES.url,
			CACHE_TTL_MS: '',
			CACHE_MAX_ENTRIES: ' ',
			APP_URL: ' ',
			QUEUE_DRIVER: undefined,
		},
		migrate: false,
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	expect(boot.context.config.get('cache.ttlMs')).toBe(5000);
	expect(boot.context.config.get('cache.maxEntries')).toBe(7);
	expect(boot.context.config.get('cache.driver')).toBe('array');
	expect(boot.context.config.get('queue.driver')).toBe('redis');
	expect(boot.config.appUrl).toBe('http://localhost:3000');
});

test('Redis entries are independent of the array store capacity', async () => {
	const {
		app: { bootstrapApp },
	} = await fixture();

	const boot = await bootstrapApp({
		environment: {
			...process.env,
			DATABASE_URL: UNOPENED_POSTGRES.url,
			CACHE_DRIVER: 'redis',
			REDIS_URL: 'redis://127.0.0.1:1',
			CACHE_MAX_ENTRIES: '10001',
		},
		migrate: false,
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	expect(boot.context.config.get('cache.driver')).toBe('redis');
});

test.each([
	[
		'a Redis cache without REDIS_URL',
		{ CACHE_DRIVER: 'redis', REDIS_URL: undefined },
		new Error('CACHE_DRIVER="redis" requires REDIS_URL to be set.'),
	],
	[
		'a Redis queue without REDIS_URL',
		{ CACHE_DRIVER: 'array', QUEUE_DRIVER: 'redis', REDIS_URL: undefined },
		new Error('QUEUE_DRIVER="redis" requires REDIS_URL to be set.'),
	],
	[
		'S3 storage without its settings',
		{ STORAGE_DRIVER: 's3', AWS_ACCESS_KEY_ID: undefined },
		new Error(
			'STORAGE_DRIVER="s3" requires AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, and AWS_BUCKET.',
		),
	],
	[
		'a removed proxy setting',
		{ TRUST_FORWARDED_FOR: 'true', TRUSTED_PROXIES: undefined, TRUSTED_PROXY_HOPS: undefined },
		new Error(
			'TRUST_FORWARDED_FOR was removed. Set TRUSTED_PROXIES to your proxy addresses or CIDR ranges, or TRUSTED_PROXY_HOPS to the number of proxies in front of the app.',
		),
	],
	[
		'an invalid tracing endpoint',
		{ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'invalid' },
		new TypeError('Invalid tracing collector endpoint.'),
	],
	[
		'an invalid tracing base endpoint',
		{ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: undefined, OTEL_EXPORTER_OTLP_ENDPOINT: 'invalid' },
		new TypeError('Invalid tracing collector endpoint.'),
	],
	[
		'an unsafe SIEM export URL',
		{ SIEM_EXPORT_URL: 'ftp://siem.example.test/events' },
		new BadRequestError('Webhook URL must use HTTPS.'),
	],
] as const)('%s fails before provisioning or migrations', async (_case, settings, expected) => {
	const reached: string[] = [];

	const {
		app: { bootstrapApp },
	} = await fixture({
		ensureDatabase: async () => {
			reached.push('provision');
		},
		migrate: async () => {
			reached.push('migrate');
		},
	});

	const failure = await bootstrapApp({
		environment: { ...process.env, DATABASE_URL: UNOPENED_POSTGRES.url, ...settings },
		migrate: true,
		onConstructed: (owner) => {
			owners.push(owner);
		},
	}).catch((error: unknown) => error);

	expect(failure).toEqual(expected);
	expect(reached).toEqual([]);
	expect(owners).toEqual([]);
});

test('production derived from defaults never provisions from a development database default', async () => {
	let provisions = 0;

	let configured: Readonly<Record<string, string | undefined>> | undefined;

	const { definition, database } = await fixture({
		ensureDatabase: async ({ environment }) => {
			provisions++;
			configured = environment;
		},
		defaults: {
			APP_ENV: 'staging',
			APP_DATABASE_URL: unopenedUrl('development_runtime'),
			DATABASE_URL: unopenedUrl('development'),
			MIGRATION_DATABASE_URL: unopenedUrl('development_migration'),
		},
	});

	const runtime = await restrictedRuntime(database);

	const app = defineApp({ ...definition, database: () => runtime.connection });

	const environment = {
		...PRODUCTION_BASELINE,
		APP_URL: 'https://staging.example.test',
		AUTH_DEV_HEADERS: 'false',
		TENANT_DEV_HEADERS: 'false',
		SESSION_SECRET: 'staging-fixture-session-secret-of-sufficient-length',
	};

	process.env.APP_DATABASE_URL = unopenedUrl('ambient');
	const onConstructed: BootstrapOptions['onConstructed'] = (owner) => {
		owners.push(owner);
	};

	// One error names every problem: the missing database URL and, because MFA is on unless
	// FEATURE_MFA=false and a blank value counts as unset, the missing keyring.
	await expect(
		app.createApp({ environment: { ...environment, FEATURE_MFA: ' ' }, onConstructed }),
	).rejects.toThrow(
		[
			'Production startup blocked by 2 problems; fix them all before restarting:',
			'  - Set KMS_ENCRYPTION_KEYRING when field encryption, outbound webhooks, or MFA is enabled. MFA is on unless FEATURE_MFA=false.',
			'  - set DATABASE_URL (or APP_DATABASE_URL) to the application database.',
		].join('\n'),
	);
	await expect(app.createApp({ environment, onConstructed })).rejects.toThrow(
		'Production startup blocked: set DATABASE_URL (or APP_DATABASE_URL) to the application database.',
	);
	expect(provisions).toBe(0);

	const boot = await app.createApp({
		environment: {
			...environment,
			APP_DATABASE_URL: unopenedUrl('explicit_runtime'),
			MIGRATION_DATABASE_URL: unopenedUrl('explicit_migration'),
		},
		onConstructed,
	});

	expect(boot.config.databaseUrl).toBe(unopenedUrl('explicit_runtime'));
	expect(configured?.DATABASE_URL).toBeUndefined();
	expect(configured?.MIGRATION_DATABASE_URL).toBe(unopenedUrl('explicit_migration'));
	expect(provisions).toBe(1);
});

test('the application entrypoint gives post-commit observers its configured budget', async () => {
	const { app } = await fixture();

	const previous = process.env.POST_COMMIT_TIMEOUT_MS;

	// The boot environment carries the budget; a different process value must not be read.
	process.env.POST_COMMIT_TIMEOUT_MS = '2222';
	try {
		const boot = await app.createApp({
			environment: { ...process.env, POST_COMMIT_TIMEOUT_MS: '1137' },
			onConstructed: (owner) => {
				owners.push(owner);
			},
		});

		const clock = spyOn(Date, 'now').mockReturnValue(50_000);

		try {
			const remaining = await boot.application.run(async (scope) => {
				let observed: number | undefined;

				await scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN).afterCommit(async () => {
					observed = defined(scope.context.deadlineAtMs) - Date.now();
				});

				return observed;
			});

			expect(remaining).toBe(1137);
		} finally {
			clock.mockRestore();
			await boot.application.stop({ reason: 'TEST_DONE' });
		}
	} finally {
		restoreEnvVar('POST_COMMIT_TIMEOUT_MS', previous);
	}
});

test('canonical provider boot completes before application route factories', async () => {
	let ready = false;

	const { app } = await fixture({
		providers: [
			defineProvider({
				name: 'test.ready',
				boot() {
					ready = true;
				},
			}),
		],
		routes() {
			expect(ready).toBe(true);

			return {};
		},
	});

	const boot = await app.createApp({
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	expect(ready).toBe(true);
	await boot.application.stop({ reason: 'TEST_DONE' });
});

test('defineApp registers one custom view provider per boot and renders its pages and errors', async () => {
	const { definition } = await fixture();

	const configured: (string | undefined)[] = [];

	const registered: (string | undefined)[] = [];

	const app = defineApp({
		...definition,
		frontend: 'react',
		createViewProvider(environment) {
			expect(Object.isFrozen(environment)).toBe(true);
			configured.push(environment.APP_NAME);

			const provider = createViewProvider({
				env: environment,
				renderPage(page, data) {
					if (page === 'home') {
						return `<main>Welcome to ${data.appName}</main>`;
					}

					if (page === 'errors/not-found') {
						return `<main>${data.appName}: ${data.message}</main>`;
					}

					throw new Error(`Unexpected page: ${page}`);
				},
			});

			return {
				...provider,
				async register(context) {
					const { container } = context;

					expect(container.has(CORE_VIEW_TOKEN)).toBe(false);
					expect(container.has(CORE_VIEW_RENDERER_TOKEN)).toBe(false);
					expect(container.has(CORE_WEB_ERROR_VIEW_TOKEN)).toBe(false);
					await provider.register?.(context);
					registered.push(environment.APP_NAME);
				},
			};
		},
		routes(dependencies) {
			const renderer = dependencies.container.resolve(CORE_VIEW_RENDERER_TOKEN);

			return {
				'/home': createHttpKernel(dependencies).document((request) =>
					renderer.render('home', {}, { request }),
				),
			};
		},
	});

	const start = (name: string) =>
		app.createAppServer({
			migrate: false,
			environment: {
				APP_ENV: 'test',
				APP_NAME: name,
				CACHE_DRIVER: 'array',
				QUEUE_DRIVER: 'sync',
				SESSION_SECRET: 'test-view-provider-secret-of-sufficient-length',
			},
			server: { port: 0, native: { hostname: '127.0.0.1' } },
			onConstructed(owner) {
				owners.push(owner);
			},
		});

	const [first, second] = await Promise.all([start('First'), start('Second')]);

	expect(configured.toSorted()).toEqual(['First', 'Second']);
	expect(registered.toSorted()).toEqual(['First', 'Second']);

	for (const [boot, name] of [
		[first, 'First'],
		[second, 'Second'],
	] as const) {
		ok(boot.server);

		const page = await fetch(new URL('/home', boot.server.url));

		expect(page.status).toBe(200);
		expect(page.headers.get('content-type')).toContain('text/html');
		expect(await page.text()).toBe(`<main>Welcome to ${name}</main>`);

		const missing = await fetch(new URL('/missing', boot.server.url));

		expect(missing.status).toBe(404);
		expect(missing.headers.get('content-type')).toContain('text/html');
		expect(missing.headers.get('cache-control')).toBe('no-store');
		expect(await missing.text()).toBe(
			`<main>${name}: The page you requested was not found.</main>`,
		);

		// A browser with cookies gets the same page inside its identity scope.
		const visited = await fetch(new URL('/missing', boot.server.url), {
			headers: { accept: 'text/html', cookie: 'theme=dark' },
		});

		expect(visited.status).toBe(404);
		expect(await visited.text()).toBe(
			`<main>${name}: The page you requested was not found.</main>`,
		);
	}
});

test('per-boot context providers register after framework bindings and boot before native routes', async () => {
	const label = createServiceToken<string>('fixture.boot-label');

	const publisher = createServiceToken<Readonly<Pick<SqlOutbox, 'publish'>>>('fixture.publisher');

	const configured: string[] = [];

	const closed: string[] = [];

	const { app } = await fixture({
		outbox: { listeners: [], token: publisher },
		createContextProviders(environment) {
			expect(Object.isFrozen(environment)).toBe(true);

			const name = environment.FIXTURE_OWNER;

			ok(name);
			configured.push(name);

			return [
				{
					name: 'fixture.owner',
					register({ container, onCleanup }) {
						expect(typeof container.resolve(publisher).publish).toBe('function');
						container.set(label, name);
						onCleanup(() => {
							closed.push(name);
						});
					},
					async boot({ container }) {
						await Promise.resolve();
						container.set(label, `ready:${container.resolve(label)}`);
					},
				},
			];
		},
		routes(dependencies) {
			const owner = dependencies.container.resolve(label);

			return {
				'/context-owner': createHttpKernel(dependencies).route(
					async () => Response.json({ owner }),
					{ auth: 'public-read', allowAnonymous: true },
				),
			};
		},
	});

	const start = (owner: string) =>
		app.createAppServer({
			migrate: false,
			environment: {
				APP_ENV: 'test',
				CACHE_DRIVER: 'array',
				QUEUE_DRIVER: 'sync',
				FEATURE_PUBLIC_READS: 'true',
				FIXTURE_OWNER: owner,
			},
			server: { port: 0, native: { hostname: '127.0.0.1' } },
			onConstructed(application) {
				owners.push(application);
			},
		});

	const [first, second] = await Promise.all([start('first'), start('second')]);

	ok(first.server);
	ok(second.server);
	expect(configured.toSorted()).toEqual(['first', 'second']);
	expect(await (await fetch(new URL('/context-owner', first.server.url))).json()).toEqual({
		owner: 'ready:first',
	});
	await first.context.dispose();
	expect(closed).toEqual(['first']);
	expect(await (await fetch(new URL('/context-owner', second.server.url))).json()).toEqual({
		owner: 'ready:second',
	});
	await second.context.dispose();
	expect(closed).toEqual(['first', 'second']);
});

test('context provider startup failure cleans up before route assembly or transport admission', async () => {
	const events: string[] = [];

	const { app } = await fixture({
		createContextProviders() {
			return [
				{
					name: 'fixture.failure',
					register({ onCleanup }) {
						onCleanup(() => {
							events.push('cleanup');
						});
					},
					boot() {
						throw new Error('Context provider boot failed.');
					},
				},
			];
		},
		routes() {
			events.push('routes');

			return {};
		},
	});

	await expect(
		app.createAppServer({
			migrate: false,
			server: { port: 0, native: { hostname: '127.0.0.1' } },
			onConstructed(application) {
				owners.push(application);
			},
			transports: [
				{
					name: 'fixture.transport',
					setup() {
						events.push('transport');
					},
				},
			],
		}),
	).rejects.toThrow('Context provider boot failed.');
	expect(events).toEqual(['cleanup']);
});

test('context providers share selected application services and their owner lifecycle', async () => {
	const token = createServiceToken<Readonly<{ label: string }>>('fixture.canonical');

	const exposed = createServiceToken<Readonly<{ label: string }>>('fixture.exposed');

	const hidden = createServiceToken<string>('fixture.hidden');

	const opened: string[] = [];

	const closed: string[] = [];

	const selected = [exposed];

	const consumed = new Set<Readonly<{ label: string }>>();

	const { app } = await fixture({
		contextServices: selected,
		createContextProviders(environment) {
			return [
				{
					name: 'fixture.consumer',
					register({ container, onCleanup }) {
						expect(container.has(hidden)).toBe(false);
						expect(container.has(token)).toBe(false);
						const resource = container.resolve(exposed);

						const owner = environment.FIXTURE_OWNER;

						ok(owner);
						expect(resource.label).toBe(owner);
						consumed.add(resource);
						onCleanup(() => {
							expect(closed).not.toContain(resource.label);
						});
					},
				},
			];
		},
		routes(dependencies) {
			const resource = dependencies.container.resolve(exposed);

			expect(consumed.has(resource)).toBe(true);

			return {
				'/context-service': createHttpKernel(dependencies).route(
					async () => Response.json(resource),
					{ auth: 'public-read', allowAnonymous: true },
				),
			};
		},
	});

	selected.push(token);
	const start = async (label: string) => {
		const instance = Object.freeze({ label });

		const boot = await app.createAppServer({
			migrate: false,
			providers: [
				defineProvider({
					name: 'fixture.services',
					services: [
						resourceService(token, {
							lifetime: 'application',
							dependencies: [] as const,
							create: () => ({
								name: 'fixture.resource',
								open() {
									opened.push(label);

									return { ok: true, value: instance };
								},
								close() {
									closed.push(label);
								},
							}),
						}),
						aliasService(exposed, token),
						valueService(hidden, label),
					],
				}),
			],
			environment: {
				APP_ENV: 'test',
				CACHE_DRIVER: 'array',
				QUEUE_DRIVER: 'sync',
				FEATURE_PUBLIC_READS: 'true',
				FIXTURE_OWNER: label,
			},
			onConstructed(application) {
				owners.push(application);
			},
			server: { port: 0, native: { hostname: '127.0.0.1' } },
		});

		expect(boot.context.container.resolve(exposed)).toBe(instance);
		ok(boot.server);
		expect(await (await fetch(new URL('/context-service', boot.server.url))).json()).toEqual(
			instance,
		);

		return boot;
	};

	const [first, second] = await Promise.all([start('first'), start('second')]);

	expect(opened.toSorted()).toEqual(['first', 'second']);
	await first.context.dispose();
	expect(closed).toEqual(['first']);
	await second.context.dispose();
	await second.context.dispose();
	expect(closed).toEqual(['first', 'second']);
});

test.each(['execution', 'execution alias', 'context collision'] as const)(
	'context service exposure rejects %s before assembling routes',
	async (kind) => {
		const execution = createServiceToken<string>('fixture.execution');

		const alias = createServiceToken<string>('fixture.execution-alias');

		const selected =
			kind === 'context collision' ? CORE_QUEUE_TOKEN : kind === 'execution' ? execution : alias;

		let routes = 0;

		const { app } = await fixture({
			contextServices: [selected],
			routes() {
				routes++;

				return {};
			},
		});

		await expect(
			app.createApp({
				services: [
					service(execution, {
						lifetime: 'execution',
						dependencies: [] as const,
						create: () => 'execution',
					}),
					aliasService(alias, execution),
				],
				onConstructed(application) {
					owners.push(application);
				},
			}),
		).rejects.toThrow(kind === 'context collision' ? 'already registered' : 'is not registered');
		expect(routes).toBe(0);
	},
);

test('native HTTP owns health/metrics, public routes and cleanup independently of ambient env', async () => {
	let healthy = true;

	const { root, definition } = await fixture({
		metrics: true,
		health: async () => {
			if (!healthy) {
				throw new Error('schema missing');
			}

			return true;
		},
	});

	await mkdir(join(root, 'src/modules/probe'), { recursive: true });
	await writeFile(
		join(root, 'src/modules/probe/index.ts'),
		`export default {name:"probe",policies:{probe:{view:()=>true,create:()=>false,update:()=>false,delete:()=>false}},providers:[{name:"probe.provider",register(){}}]};`,
	);
	const outboxToken =
		createServiceToken<
			Readonly<Pick<import('@getstrata/core/events/outbox').SqlOutbox, 'publish'>>
		>('test.outbox');

	const app = defineApp({ ...definition, outbox: { listeners: [], token: outboxToken } });

	const boot = await app.createAppServer({
		server: { port: 0, native: { hostname: '127.0.0.1' } },
		runtimeMetrics: { failedJobs: {}, outbox: {} },
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	expect(boot.context.container.resolve(outboxToken)).toBe(boot.outbox);
	const url = defined(boot.server).url;

	const healthyResponse = await fetch(new URL('/health', url));

	expect(healthyResponse.status).toBe(200);
	expect(await healthyResponse.text()).toBe('ok');
	healthy = false;
	// Schema probes retain their bounded application cache; HTTP clients never cache them.
	const degraded = await waitForHealthDegradation(new URL('/health', url));

	expect(degraded.status).toBe(503);
	expect(await degraded.text()).toBe('degraded');
	expect((await fetch(new URL('/ready', url))).status).toBe(503);
	process.env.METRICS_TOKEN = 'different-after-start';
	expect((await fetch(new URL('/metrics', url))).status).toBe(200);
	expect((await boot.application.stop({ reason: 'TEST_DONE' })).successful).toBe(true);
	await expect(fetch(new URL('/health', url))).rejects.toBeDefined();
});

test.each(['none', 'rls'] as const)(
	'an unready schema names its reason to an operator (%s)',
	async (tenancy) => {
		let healthy = true;

		const { app, database, root } = await fixture({ tenancy, health: async () => healthy });

		const admin = connect(database);

		if (tenancy === 'rls') {
			await admin.unsafe(
				'CREATE TABLE tenant (id integer, slug text, status text); GRANT SELECT ON tenant TO PUBLIC',
			);
		}

		// A run of the schema check is shared for an interval, so each condition gets its own boot.
		const probesFor = async () => {
			const boot = await app.createApp({
				environment: {
					...process.env,
					RLS_UNISOLATED_TABLES: 'tenant,framework_migrations',
				},
				onConstructed: (owner) => {
					owners.push(owner);
				},
			});

			return boot.application.run((scope) => scope.resolve(HEALTH_PROBES_TOKEN));
		};

		const report = async () => (await probesFor()).schemaReport();

		expect(await report()).toEqual({ ok: true });
		healthy = false;
		expect(await report()).toEqual({
			ok: false,
			reason: 'The health check of defineApp returned false.',
		});
		healthy = true;

		if (tenancy === 'rls') {
			// A boot refuses an unisolated table, so it appears after this one.
			const probes = await probesFor();

			await admin.unsafe('CREATE TABLE loose (id integer)');
			expect((await probes.schemaReport()).reason).toStartWith(
				'Tenant isolation is incomplete: loose ',
			);
			await admin.unsafe('DROP TABLE loose');
		}

		await mkdir(join(root, 'src/db/migrations'), { recursive: true });
		await writeFile(
			join(root, 'src/db/migrations/0001_pending.ts'),
			'export default { name: "0001_pending", async up() {}, async down() {} };',
		);
		// The table records none of the deployed migration files.
		await admin.unsafe(
			'CREATE TABLE framework_migrations (name text, checksum text, application_order bigint); GRANT SELECT ON framework_migrations TO PUBLIC',
		);
		expect(await report()).toEqual({
			ok: false,
			reason: 'The recorded migrations differ from the deployed migration files.',
		});
	},
);

test('outbox worker acquires and releases its polling resource', async () => {
	const { app, database } = await fixture();

	await createOutboxTables(database);
	const boot = await app.bootstrapApp({
		mode: 'outbox-worker',
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	expect(boot.outboxWorker).toBeDefined();
	const polling = boot.outboxWorker.start();

	await new Promise<void>((resolve) => setImmediate(resolve));
	await expect(
		boot.invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'outbox-test' } },
			({ database }) =>
				database.transaction((tx) => boot.outbox.publish(tx, 'undeclared', {}, { tenantId: null })),
		),
	).rejects.toThrow();
	expect((await boot.application.stop({ reason: 'TEST_DONE' })).successful).toBe(true);
	await polling;
});

test('SCIM in an app without RLS resolves the authenticated directory', async () => {
	const { app, database } = await fixture({
		routes: (dependencies) => {
			const route = createHttpKernel(dependencies).route(
				async (_request, { established }) => Response.json(established.tenant),
				{ scim: [] },
			);

			return { '/directory': { GET: route, POST: route } };
		},
	});

	await connect(database).unsafe(`
		CREATE TABLE tenant (id INTEGER PRIMARY KEY, slug TEXT);
		INSERT INTO tenant VALUES (7, 'directory');
	`);

	const boot = await app.createAppServer({
		environment: {
			APP_ENV: 'development',
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
			FEATURE_SCIM: 'true',
			SCIM_TENANT_TOKENS: '7:fixture-directory-token,8:missing-tenant-token',
		},
		migrate: false,
		server: { port: 0, native: { hostname: '127.0.0.1' } },
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	const url = new URL('/directory', defined(boot.server).url);

	const response = await fetch(url, {
		headers: { authorization: 'Bearer fixture-directory-token' },
	});

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ id: 7, slug: 'directory' });
	expect(
		(await fetch(url, { headers: { authorization: 'Bearer missing-tenant-token' } })).status,
	).toBe(401);
	const oversized = await fetch(url, {
		method: 'POST',
		headers: {
			authorization: 'Bearer fixture-directory-token',
			'content-type': 'application/scim+json',
		},
		body: 'x'.repeat(2 * 1024 * 1024),
	});

	expect(oversized.status).toBe(413);
	expect(oversized.headers.get('content-type')).toContain('application/scim+json');
	expect(await oversized.json()).toEqual({
		schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
		status: '413',
		detail: 'Payload Too Large',
	});
});

test('starter shares selected tenant metadata between SCIM and durable delivery', async () => {
	const delivered: (TenantContext | null)[] = [];

	const expected = { id: 7, slug: 'fixture', metadata: { locale: 'fr' } };

	const { app, database } = await fixture({
		tenancy: 'rls',
		async resolveTenant(database, id) {
			const [row] = await database.execute<{ id: number; slug: string; locale: string }>({
				text: 'SELECT id, slug, locale FROM tenant WHERE id = $1',
				params: [id],
			});

			return row ? { id: row.id, slug: row.slug, metadata: { locale: row.locale } } : null;
		},
		outbox: {
			listeners: [
				{
					name: 'fixture.deliver',
					event: 'fixture.created',
					async handle() {
						delivered.push(currentTenant());
					},
				},
			],
		},
		routes: (dependencies) => ({
			'/directory': createHttpKernel(dependencies).route(
				async (_request, { established }) => Response.json(established.tenant),
				{ scim: [] },
			),
		}),
	});

	await createOutboxTables(database, true);
	const seed = connect(database);

	await seed.unsafe('CREATE TABLE tenant (id INTEGER PRIMARY KEY, slug TEXT, locale TEXT)');
	await seed.unsafe("INSERT INTO tenant VALUES (7, 'fixture', 'fr')");
	const { role } = await rlsConfiguration(database);

	await seed.unsafe(`REVOKE ALL ON tenant FROM ${role}`);

	const environment = {
		APP_ENV: 'development',
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		FEATURE_SCIM: 'true',
		SCIM_TENANT_TOKENS: '7:fixture-directory-token,8:missing-tenant-token',
	};

	const onConstructed: NonNullable<BootstrapOptions['onConstructed']> = (owner) => {
		owners.push(owner);
	};

	const boot = await app.createAppServer({
		environment,
		migrate: false,
		server: { port: 0, native: { hostname: '127.0.0.1' } },
		onConstructed,
	});

	ok(boot.server);
	const url = new URL('/directory', boot.server.url);

	const response = await fetch(url, {
		headers: { authorization: 'Bearer fixture-directory-token' },
	});

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual(expected);
	expect((await fetch(url)).status).toBe(401);
	expect(
		(await fetch(url, { headers: { authorization: 'Bearer missing-tenant-token' } })).status,
	).toBe(401);
	await boot.invoke(
		{ kind: 'command', actor: { kind: 'system', policy: 'fixture' }, tenant: { id: expected.id } },
		({ database, policy }) =>
			policy.run(database, { kind: 'tenant', tenantId: expected.id }, (tx) =>
				boot.outbox.publish(tx, 'fixture.created', {}, { tenantId: expected.id }),
			),
	);
	const worker = await app.bootstrapApp({
		environment,
		migrate: false,
		mode: 'outbox-worker',
		onConstructed,
	});

	const polling = worker.outboxWorker.start();

	try {
		const deadline = Date.now() + 5000;

		while (!delivered.length && Date.now() < deadline) {
			await Bun.sleep(10);
		}

		expect(delivered).toEqual([expected]);
	} finally {
		await worker.outboxWorker.stop();
		await polling;
	}
});

test('starter flow jobs bind each boot to its own publish-only outbox', async () => {
	const entered = Promise.withResolvers<string>();

	const Task = defineJob({
		name: 'fixture.flow.task',
		dependencies: {},
		handle({ message }: { message: string }) {
			entered.resolve(message);
		},
	});

	const flows = JobFlows.define(APPLICATION_OUTBOX, [Task]);

	const { app, database } = await fixture({ outbox: { listeners: [flows.listener] } });

	await createOutboxTables(database);
	const sql = connect(database);

	await createJobFlowMigration('flows').up(sql);
	const onConstructed: NonNullable<BootstrapOptions['onConstructed']> = (owner) => {
		owners.push(owner);
	};

	const producer = await app.createApp({ onConstructed });

	const worker = await app.bootstrapApp({ mode: 'outbox-worker', migrate: false, onConstructed });

	expect(Object.keys(producer.outbox)).toEqual(['publish']);
	expect(Object.keys(worker.outbox)).toEqual(['publish']);
	const envelope = { kind: 'command', actor: { kind: 'system', policy: 'fixture' } } as const;

	const work = flows.using(producer.outbox);

	expect(flows.using(producer.outbox)).toBe(work);
	expect(flows.using(worker.outbox)).not.toBe(work);
	const other = JobFlows.define(APPLICATION_OUTBOX, [Task]).using(producer.outbox);

	await expect(
		producer.invoke(envelope, ({ database }) =>
			database.transaction((tx) =>
				other.chain(tx, [other.step(Task, { message: 'wrong listener' })]),
			),
		),
	).rejects.toThrow('registered flow listener');
	const step = work.step(Task, { message: 'dispatched' });

	const id = await producer.invoke(envelope, ({ database }) =>
		database.transaction((tx) => work.chain(tx, [step])),
	);

	ok(id);
	await expect(
		worker.invoke(envelope, ({ database }) => database.transaction((tx) => work.status(tx, id))),
	).rejects.toThrow();
	const fake = flows.using({ publish: producer.outbox.publish });

	await expect(
		producer.invoke(envelope, ({ database }) => database.transaction((tx) => fake.status(tx, id))),
	).rejects.toThrow();
	const polling = worker.outboxWorker.start();

	try {
		expect(await bounded(entered.promise, 'flow worker')).toBe('dispatched');
		// Stop only after the worker commits progress and acknowledges the delivery.
		const deadline = Date.now() + 3000;

		const completed = async () =>
			(
				await sql.unsafe<{ status: string }[]>(
					'SELECT status FROM strata_outbox_delivery WHERE event_id=$1',
					[`flow.${id}.0`],
				)
			)[0]?.status === 'completed';

		while (!(await completed()) && Date.now() < deadline) {
			await Bun.sleep(10);
		}

		expect(await completed()).toBe(true);
		expect(
			await producer.invoke(envelope, ({ database }) =>
				database.transaction((tx) => work.status(tx, id)),
			),
		).toMatchObject({ finished: true, completed: 1 });
	} finally {
		await worker.outboxWorker.stop();
		await polling;
	}
});

test('starter command outbox operations reuse the publishing owner and stay out of HTTP and workers', async () => {
	const operationsToken = createServiceToken<Readonly<Pick<SqlOutbox, 'getDelivery' | 'replay'>>>(
		'fixture.outbox.operations',
	);

	const publisherToken = createServiceToken<Readonly<Pick<SqlOutbox, 'publish'>>>(
		'fixture.outbox.publisher',
	);

	const listener = 'fixture.effect';

	const operatorAtRegistration: boolean[] = [];

	const { app, database } = await fixture({
		outbox: {
			listeners: [{ name: listener, event: 'fixture.created', async handle() {} }],
			token: publisherToken,
			operationsToken,
		},
		createContextProviders: () => [
			{
				name: 'fixture.outbox-mode',
				register({ container }) {
					operatorAtRegistration.push(container.has(operationsToken));
				},
			},
		],
	});

	await createOutboxTables(database);
	const onConstructed: NonNullable<BootstrapOptions['onConstructed']> = (owner) => {
		owners.push(owner);
	};

	const command = await app.createApp({ onConstructed });

	const operations = command.context.container.resolve(operationsToken);

	expect(Object.keys(operations).sort()).toEqual(['getDelivery', 'replay']);
	expect(Object.isFrozen(operations)).toBe(true);
	expect(command.context.container.resolve(publisherToken)).toBe(command.outbox);
	expect(Object.keys(command.outbox)).toEqual(['publish']);
	const envelope = { kind: 'command', actor: { kind: 'system', policy: 'fixture' } } as const;

	const id = await command.invoke(envelope, ({ database }) =>
		database.transaction((tx) =>
			command.outbox.publish(tx, 'fixture.created', {}, { tenantId: null }),
		),
	);

	const read = () =>
		command.invoke(envelope, ({ database }) => operations.getDelivery(database, id, listener));

	expect(await read()).toMatchObject({ status: 'pending', attempts: 0 });
	await command.invoke(envelope, async ({ database }) => {
		await database.execute({
			text: "UPDATE strata_outbox_delivery SET status = 'failed', attempts = 5 WHERE event_id = $1",
			params: [id],
		});
	});
	expect(await read()).toMatchObject({ status: 'failed', attempts: 5 });
	await operations.replay(id, listener);
	expect(await read()).toMatchObject({ status: 'pending', attempts: 0 });
	const http = await app.createAppServer({
		migrate: false,
		server: { port: 0, native: { hostname: '127.0.0.1' } },
		onConstructed,
	});

	const worker = await app.bootstrapApp({ mode: 'outbox-worker', migrate: false, onConstructed });

	expect(operatorAtRegistration).toEqual([true, false, false]);

	for (const other of [http, worker]) {
		expect(other.context.container.has(operationsToken)).toBe(false);
		expect(other.context.container.resolve(publisherToken)).toBe(other.outbox);
		expect(Object.keys(other.outbox)).toEqual(['publish']);
	}

	await expect(
		http.invoke(envelope, ({ database }) => operations.getDelivery(database, id, listener)),
	).rejects.toThrow();
});

test('invalid config and missing worker transport reject before schema side effects', async () => {
	let schemaChanges = 0;

	const { app } = await fixture({
		ensureDatabase: async () => {
			schemaChanges++;
		},
		migrate: async () => {
			schemaChanges++;
		},
	});

	process.env.PORT = '123garbage';
	await expect(app.bootstrapApp()).rejects.toThrow();
	process.env.PORT = '3000';
	await expect(app.bootstrapApp({ mode: 'worker' })).rejects.toThrow('REDIS_URL');
	expect(schemaChanges).toBe(0);
});

test('a Redis older than the supported minimum refuses every boot mode before schema side effects', async () => {
	let schemaChanges = 0;

	const { app } = await fixture({
		ensureDatabase: async () => {
			schemaChanges++;
		},
		migrate: async () => {
			schemaChanges++;
		},
	});

	const redis = startFakeRedisServer('8.11.3');

	try {
		for (const mode of ['http', 'command', 'worker'] as const) {
			await expect(
				app.bootstrapApp({
					mode,
					migrate: true,
					environment: { ...process.env, REDIS_URL: redis.url },
				}),
				mode,
			).rejects.toThrow(
				'The Redis server behind REDIS_URL is 8.11; Strata requires Redis 8.12 or newer.',
			);
		}
	} finally {
		redis.stop();
	}

	expect(schemaChanges).toBe(0);
});

async function startPublicTenantServer(
	publicTenancy?: PublicTenancyOptions,
	appUrl = 'https://app.example.test',
	createPublicTenancy?: PublicTenancyFactory,
) {
	const { definition } = await fixture({
		tenancy: 'rls',
		routes: (dependencies) => ({
			'/tenant': createHttpKernel(dependencies).route(
				async (_request, { established }) => Response.json({ tenant: established.tenant.id }),
				{ auth: 'public-read', allowAnonymous: true },
			),
		}),
	});

	Object.assign(process.env, {
		...PRODUCTION_BASELINE,
		APP_ENV: 'production',
		APP_URL: appUrl,
		// The fixture binds its real pool explicitly. Keep CI credentials out of production config.
		DATABASE_URL: UNOPENED_POSTGRES.url,
		POSTGRES_PASSWORD: crypto.randomUUID(),
		STRATA_APP_PASSWORD: crypto.randomUUID(),
		APP_DEBUG: 'false',
		AUTH_DEV_HEADERS: 'false',
		TENANT_DEV_HEADERS: 'false',
		FEATURE_SCIM: 'false',
	});
	process.env.OPERATIONS_DATABASE_URL = defined(definition.defaults?.OPERATIONS_DATABASE_URL);
	delete process.env.ADMIN_API_TOKEN;
	delete process.env.MEMBER_API_TOKEN;
	delete process.env.CSRF_TARGET_ORIGIN;

	const app = defineApp({
		...definition,
		publicTenancy,
		createPublicTenancy,
		auth: {
			...definition.auth,
			create(options) {
				const auth = definition.auth.create(options);

				return {
					...auth,
					metadata: () => ({
						authenticate: async (request) =>
							request.headers.get('authorization') === 'Bearer account-fixture'
								? {
										status: 'authenticated',
										user: { isActive: true, authVersion: 0, id: 10, role: 'member' },
										credentialSource: 'basic',
									}
								: { status: 'absent', user: null, credentialSource: null },
						memberships: async () => [],
						userTenantId: async () => 7,
						tenant: async (id) => ([1, 7, 8].includes(id) ? { id, slug: `tenant-${id}` } : null),
					}),
				};
			},
		},
	});

	const { server, context } = await app.createAppServer({
		server: { port: 0, native: { hostname: '127.0.0.1' } },
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	ok(server, 'Expected a native HTTP listener');

	const request = (host: string, headers?: Record<string, string>, signal?: AbortSignal) =>
		fetch(new URL('/tenant', server.url), { headers: { host, ...headers }, signal });

	return { request, tenancy: context.container.resolve(CORE_PUBLIC_TENANCY_TOKEN) };
}

test('starter guest metadata resolves the tenant directory through operations', async () => {
	const tenant = { id: 7, slug: 'catalog' };

	const domains = new Map([
		['catalog.example.test', tenant.id],
		['missing.example.test', 8],
	]);

	const { app, database } = await fixture({
		tenancy: 'rls',
		auth: {
			token: createServiceToken<ApplicationAuthServices>('fixture.guest-auth'),
			create: (options) =>
				createGuestServices(options, {
					...defineAuth({ guards: [] }),
					serverViews: false,
					tenantTable: true,
				}),
		},
		publicTenancy: { resolveTenantId: async (host) => domains.get(host) ?? null },
		routes: (dependencies) => ({
			'/tenant': createHttpKernel(dependencies).route(
				async (_request, { established }) => Response.json(established.tenant),
				{ auth: 'public-read', allowAnonymous: true },
			),
		}),
	});

	const { role } = await rlsConfiguration(database);

	await connect(database).unsafe(`
		CREATE TABLE tenant (id INTEGER PRIMARY KEY, slug TEXT);
		INSERT INTO tenant VALUES (7, 'catalog');
		REVOKE ALL ON tenant FROM ${role};
	`);

	const boot = await app.createAppServer({
		migrate: false,
		server: { port: 0, native: { hostname: '127.0.0.1' } },
		onConstructed(owner) {
			owners.push(owner);
		},
	});

	const url = new URL('/tenant', defined(boot.server).url);

	const response = await fetch(url, { headers: { host: 'catalog.example.test' } });

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual(tenant);
	expect((await fetch(url, { headers: { host: 'missing.example.test' } })).status).toBe(403);
});

test('starter resolves app-owned domains from each boot database and proxy policy', async () => {
	// Provisioned first: the fixture clears the database variables the administrator connection reads.
	const owned = { one: await provision('b5_domains_one'), two: await provision('b5_domains_two') };

	const { definition } = await fixture();

	for (const [name, id] of [
		['one', 7],
		['two', 8],
	] as const) {
		const seed = connect(owned[name]);

		await seed.unsafe(
			'CREATE TABLE approved_domains (hostname TEXT PRIMARY KEY, tenant_id INTEGER)',
		);
		await seed.unsafe('INSERT INTO approved_domains VALUES ($1, $2), ($3, $4)', [
			'primary.example.test',
			id,
			'forwarded.example.test',
			9,
		]);
	}

	const configured = {
		one: await rlsConfiguration(owned.one),
		two: await rlsConfiguration(owned.two),
	};

	const app = defineApp({
		...definition,
		tenancy: 'rls',
		database: (env) => configured[env.FIXTURE_NAME === 'two' ? 'two' : 'one'].connection,
		createPublicTenancy({ environment, invoke }) {
			expect(Object.isFrozen(environment)).toBe(true);

			if (environment.TENANT_DEV_HEADERS === 'true') {
				return undefined;
			}

			return {
				async resolveTenantId(hostname) {
					return invoke(
						{ kind: 'request', actor: { kind: 'system', policy: 'fixture.domain-directory' } },
						async ({ database }) => {
							const [row] = await database.execute<{ tenant_id: number }>({
								text: 'SELECT tenant_id FROM approved_domains WHERE hostname = $1',
								params: [hostname],
							});

							return row?.tenant_id ?? null;
						},
					);
				},
			};
		},
		auth: {
			...definition.auth,
			create(options) {
				const auth = definition.auth.create(options);

				return {
					...auth,
					metadata: (ports) => ({
						...auth.metadata(ports),
						tenant: async (id) => ({ id, slug: `tenant-${id}` }),
					}),
				};
			},
		},
		routes: (dependencies) => ({
			'/tenant': createHttpKernel(dependencies).route(
				async (_request, { established }) => Response.json({ tenant: established.tenant.id }),
				{ auth: 'public-read', allowAnonymous: true },
			),
		}),
	});

	const start = (name: 'one' | 'two', trustProxy: boolean, devHeaders = false) =>
		app.createAppServer({
			migrate: false,
			environment: {
				APP_ENV: 'development',
				CACHE_DRIVER: 'array',
				QUEUE_DRIVER: 'sync',
				FIXTURE_NAME: name,
				RLS_UNISOLATED_TABLES: 'approved_domains',
				DATABASE_URL: configured[name].connection.url,
				OPERATIONS_DATABASE_URL: configured[name].operationsUrl,
				...(trustProxy ? { TRUSTED_PROXIES: '127.0.0.1', TRUST_FORWARDED_HOST: 'true' } : {}),
				TENANT_DEV_HEADERS: String(devHeaders),
			},
			server: { port: 0, native: { hostname: '127.0.0.1' } },
			onConstructed(owner) {
				owners.push(owner);
			},
		});

	const [first, second] = await Promise.all([start('one', true), start('two', false)]);

	for (const [boot, direct, forwarded] of [
		[first, 7, 9],
		[second, 8, 8],
	] as const) {
		ok(boot.server);
		const url = new URL('/tenant', boot.server.url);

		const tenancy = boot.context.container.resolve(CORE_PUBLIC_TENANCY_TOKEN);

		expect(await tenancy.resolveTenantId('primary.example.test')).toBe(direct);
		const response = await fetch(url, { headers: { host: 'PRIMARY.example.test.:443' } });

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ tenant: direct });
		const proxy = await fetch(url, {
			headers: { host: 'primary.example.test', 'x-forwarded-host': 'forwarded.example.test' },
		});

		expect(proxy.status).toBe(200);
		expect(await proxy.json()).toEqual({ tenant: forwarded });
		expect((await fetch(url, { headers: { host: 'unknown.example.test' } })).status).toBe(403);
	}

	const development = await start('one', false, true);

	ok(development.server);
	expect(development.context.container.has(CORE_PUBLIC_TENANCY_TOKEN)).toBe(false);
	const response = await fetch(new URL('/tenant', development.server.url), {
		headers: { host: 'unconfigured.example.test', 'x-tenant-id': '8' },
	});

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ tenant: 8 });
});

test.each(['request', 'request with caller signal', 'caller'] as const)(
	'starter cancels a database-backed host lookup from %s',
	async (cancelFrom) => {
		const started = Promise.withResolvers<void>();

		const disconnected = Promise.withResolvers<{ reason: unknown }>();

		const resume = Promise.withResolvers<void>();

		const finished = Promise.withResolvers<void>();

		const client = new AbortController();

		const caller = new AbortController();

		const callerAbort = new Error('The caller cancelled the host lookup.');

		let queryCompleted = false;

		let lookupError: unknown;

		const { request } = await startPublicTenantServer(undefined, undefined, ({ invoke }) => ({
			async resolveTenantId() {
				const signal = currentRequestMeta().request?.signal;

				ok(signal, 'Expected a native request signal');
				signal.addEventListener('abort', () => disconnected.resolve({ reason: signal.reason }), {
					once: true,
				});

				try {
					return await invoke(
						{
							kind: 'request',
							actor: { kind: 'system', policy: 'fixture.domain-directory' },
							...(cancelFrom === 'request' ? {} : { signal: caller.signal }),
						},
						async ({ database }) => {
							started.resolve();
							await resume.promise;

							const [row] = await database.execute<{ id: number }>({
								text: 'SELECT 7 AS id',
								params: [],
							});

							queryCompleted = true;

							return row?.id ?? null;
						},
					);
				} catch (error) {
					lookupError = error;
					throw error;
				} finally {
					finished.resolve();
				}
			},
		}));

		const response = request('approved.example.test', undefined, client.signal);

		void response.catch(() => {});

		async function observeAbort() {
			await Promise.race([
				started.promise,
				response.then(() => {
					throw new Error('The request completed before the lookup started.');
				}),
			]);

			if (cancelFrom === 'caller') {
				caller.abort(callerAbort);

				return { reason: callerAbort };
			}

			client.abort();

			return disconnected.promise;
		}

		const { reason } = await bounded(observeAbort(), 'host lookup start and cancellation').finally(
			() => resume.resolve(),
		);

		await bounded(finished.promise, 'host lookup completion');
		await bounded(
			response.catch(() => {}),
			'HTTP request completion',
		);
		expect(queryCompleted).toBe(false);
		expect(lookupError).toBe(reason);
	},
);

test('starter tenancy factories can configure persistence before startup but cannot use it yet', async () => {
	let provisioned = false;

	const { app } = await fixture({
		ensureDatabase: async () => {
			provisioned = true;
		},
		createPublicTenancy({ invoke }) {
			void invoke({ kind: 'command', actor: { kind: 'system', policy: 'fixture' } }, () => null);

			return undefined;
		},
	});

	await expect(app.bootstrapApp()).rejects.toThrow('Application persistence is not available');
	expect(provisioned).toBe(false);
});

test('starter falls back to static public tenancy only when the boot factory returns undefined', async () => {
	const staticTenancy: PublicTenancyOptions = {
		resolveTenantId: async (host) => (host === 'static.example.test' ? 7 : null),
	};

	const fallback = await startPublicTenantServer(staticTenancy, undefined, () => undefined);

	const staticResponse = await fallback.request('static.example.test');

	expect(staticResponse.status).toBe(200);
	expect(await staticResponse.json()).toEqual({ tenant: 7 });
	expect(await fallback.tenancy.resolveTenantId('static.example.test')).toBe(7);
	const active = await startPublicTenantServer(staticTenancy, undefined, () => ({
		resolveTenantId: async (host) => (host === 'dynamic.example.test' ? 8 : null),
	}));

	const dynamicResponse = await active.request('dynamic.example.test');

	expect(dynamicResponse.status).toBe(200);
	expect(await dynamicResponse.json()).toEqual({ tenant: 8 });
	expect(await active.tenancy.resolveTenantId('static.example.test')).toBeNull();
	expect((await active.request('static.example.test')).status).toBe(403);
});

test('starter native HTTP defaults to the APP_URL host and ignores forwarding', async () => {
	const { request } = await startPublicTenantServer();

	const approved = await request('app.example.test', { 'x-forwarded-host': 'other.example.test' });

	expect(approved.status).toBe(200);
	expect(await approved.json()).toEqual({ tenant: 1 });
	expect(
		(await request('other.example.test', { 'x-forwarded-host': 'app.example.test' })).status,
	).toBe(403);
});

test('starter normalizes the configured canonical host in both public tenancy paths', async () => {
	const { request, tenancy } = await startPublicTenantServer(
		undefined,
		'https://APP.example.test.:8443',
	);

	expect(await tenancy.resolveTenantId('app.example.test')).toBe(1);
	expect(await tenancy.resolveTenantId('other.example.test')).toBeNull();
	const canonical = await request('app.example.test');

	expect(canonical.status).toBe(200);
	expect(await canonical.json()).toEqual({ tenant: 1 });
	expect((await request('APP.example.test.:8443')).status).toBe(200);
	expect((await request('other.example.test')).status).toBe(403);
});

for (const trusted of [false, true]) {
	test(`starter native HTTP resolves app-owned hosts with proxy trust ${trusted}`, async () => {
		const domains = new Map([
			['catalog.example.test', 7],
			['other.example.test', 8],
			['missing.example.test', 9],
		]);

		if (trusted) {
			process.env.TRUSTED_PROXIES = '127.0.0.1';
			process.env.TRUST_FORWARDED_HOST = 'true';
		}

		const { request, tenancy } = await startPublicTenantServer({
			resolveTenantId: async (host) => domains.get(host) ?? null,
		});

		const catalog = await request('CATALOG.example.test.:443', { 'x-tenant-id': '8' });

		expect(catalog.status).toBe(200);
		expect(await catalog.json()).toEqual({ tenant: 7 });
		const other = await request('other.example.test');

		expect(other.status).toBe(200);
		expect(await other.json()).toEqual({ tenant: 8 });
		expect((await request('app.example.test')).status).toBe(403);
		expect((await request('missing.example.test')).status).toBe(403);
		const forwarded = await request('catalog.example.test', {
			'x-forwarded-host': 'other.example.test',
			'x-forwarded-for': '127.0.0.1',
		});

		expect(forwarded.status).toBe(200);
		expect(await forwarded.json()).toEqual({ tenant: trusted ? 8 : 7 });
		const authorization = { authorization: 'Bearer account-fixture' };

		const account = await request('other.example.test', authorization);

		expect(account.status).toBe(200);
		expect(await account.json()).toEqual({ tenant: 7 });
		expect((await request('unknown.example.test', authorization)).status).toBe(403);
		expect(await tenancy.resolveTenantId('catalog.example.test')).toBe(7);
		expect(await tenancy.resolveTenantId('app.example.test')).toBeNull();
	});
}

test('production metrics without a scrape token advertise only the unavailable response', async () => {
	const { definition, database } = await fixture({ metrics: true });

	const runtime = await restrictedRuntime(database);

	const app = defineApp({ ...definition, database: () => runtime.connection });

	const environment = {
		...PRODUCTION_BASELINE,
		APP_ENV: 'production',
		APP_URL: 'https://app.example.test',
		DATABASE_URL: UNOPENED_POSTGRES.url,
		AUTH_DEV_HEADERS: 'false',
		TENANT_DEV_HEADERS: 'false',
		SESSION_SECRET: 'production-fixture-session-secret-of-sufficient-length',
	};

	const { inventory } = await app.inspectRoutes(environment);

	const scrape = inventory.find(({ path, method }) => path === '/metrics' && method === 'GET');

	expect(scrape?.openApi?.responses).toEqual({ 404: { description: 'Scrape unavailable' } });
	const boot = await app.createAppServer({
		environment,
		server: { port: 0, native: { hostname: '127.0.0.1' } },
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	const url = new URL('/metrics', defined(boot.server).url);

	expect((await fetch(url)).status).toBe(404);
});

test('production entrypoint snapshots host policy and drains HTTP on its installed signal', async () => {
	const { serveApplication } = await import('../../src/bootstrap/application');

	const { HTTP_PERSISTENCE_OPTIONS } = await import('../../src/bootstrap/httpPersistence');

	const { definition, database } = await fixture({ metrics: true });

	const runtime = await restrictedRuntime(database);

	const app = defineApp({ ...definition, database: () => runtime.connection });

	Object.assign(process.env, {
		...PRODUCTION_BASELINE,
		APP_ENV: 'production',
		APP_URL: 'https://app.example.test',
		// The fixture binds its real pool explicitly. Keep CI credentials out of production config.
		DATABASE_URL: UNOPENED_POSTGRES.url,
		POSTGRES_PASSWORD: crypto.randomUUID(),
		STRATA_APP_PASSWORD: crypto.randomUUID(),
		APP_DEBUG: 'false',
		AUTH_DEV_HEADERS: 'false',
		TENANT_DEV_HEADERS: 'false',
		// CI enables SCIM for the shared fixture; this app has no SCIM integration or token.
		FEATURE_SCIM: 'false',
		CSRF_TARGET_ORIGIN: 'https://app.example.test',
	});
	for (const key of [
		'ADMIN_API_TOKEN',
		'MEMBER_API_TOKEN',
		'SCIM_BEARER_TOKEN',
		'JWT_SECRET',
		'OAUTH_STATE_SECRET',
		'KMS_ENCRYPTION_KEY',
		'KMS_ENCRYPTION_KEYRING',
		'STRIPE_WEBHOOK_SECRET',
		'METRICS_TOKEN',
	]) {
		delete process.env[key];
	}

	const originalExit = process.exit;

	const signals = ['SIGINT', 'SIGTERM'] as const;

	const previous = new Map(signals.map((signal) => [signal, new Set(process.listeners(signal))]));

	let exited!: (code: number) => void;

	const exitCode = new Promise<number>((resolve) => {
		exited = resolve;
	});

	process.exit = ((code?: number | string | null) => {
		exited(Number(code));

		return undefined as never;
	}) as typeof process.exit;
	try {
		const environment = {
			...process.env,
			SHUTDOWN_TIMEOUT_MS: '4321',
			PASSWORD_RESET_MAX_PENDING: '7',
			METRICS_TOKEN: 'captured-metrics-token-000000000000000000000000000000000000000000000000000',
		};

		// The coordinator takes the boot snapshot's timeout; the process value is never read.
		process.env.SHUTDOWN_TIMEOUT_MS = 'not-a-number';
		const boot = await serveApplication(() =>
			app.createAppServer({
				environment,
				server: { port: 0, native: { hostname: '127.0.0.1' } },
				onConstructed: (owner) => {
					owners.push(owner);
				},
			}),
		);

		delete process.env.SHUTDOWN_TIMEOUT_MS;
		expect(boot.config.shutdownTimeoutMs).toBe(4321);
		const metrics = new URL('/metrics', defined(boot.server).url);

		const authorization = 'Bearer ' + environment.METRICS_TOKEN;

		environment.METRICS_TOKEN = 'changed-after-boot';
		expect((await fetch(metrics)).status).toBe(404);
		expect(
			(await fetch(metrics, { headers: { authorization: 'Bearer ' + environment.METRICS_TOKEN } }))
				.status,
		).toBe(404);
		const scrape = await fetch(metrics, { headers: { authorization } });

		expect(scrape.status).toBe(200);
		// The reset dispatcher takes its bound from the boot environment and reports drops.
		const scraped = await scrape.text();

		expect(scraped).toContain('strata_password_reset_max_pending 7\n');
		expect(scraped).toContain('strata_password_reset_dropped_total 0\n');

		const options = boot.context.container.resolve(HTTP_PERSISTENCE_OPTIONS);

		process.env.APP_URL = 'http://changed.example';
		const publicTenancy = defined(options.publicTenancy);

		expect(await publicTenancy.resolveTenantId('app.example.test')).toBe(1);
		expect(await publicTenancy.resolveTenantId('changed.example')).toBeNull();
		const listener = process
			.listeners('SIGTERM')
			.find((item) => ![...defined(previous.get('SIGTERM'))].some((old) => old === item));

		ok(listener, 'Expected a new SIGTERM listener');
		const deadlines = spyOn(globalThis, 'setTimeout');

		try {
			listener('SIGTERM');
			expect(await exitCode).toBe(0);
			const durations = deadlines.mock.calls.map((call) => call[1]);

			expect(durations).toContain(4321);
			expect(durations).toContain(4321 + 250);
		} finally {
			deadlines.mockRestore();
		}

		expect((await boot.application.completion).successful).toBe(true);
	} finally {
		process.exit = originalExit;
		for (const signal of signals) {
			for (const listener of process.listeners(signal)) {
				if (!defined(previous.get(signal)).has(listener)) {
					process.off(signal, listener);
				}
			}
		}
	}
});

test('entrypoint reports an unsuccessful owner shutdown through its installed signal callback', async () => {
	const { serveApplication } = await import('../../src/bootstrap/application');

	const released = new Error('Application fixture disposal failed');

	const { app } = await fixture({
		providers: [
			defineProvider({
				name: 'disposal-fixture',
				async setup(scope) {
					await scope.acquire({
						name: 'fixture resource',
						open: () => ({ ok: true, value: 1 }),
						close() {
							throw released;
						},
					});
				},
			}),
		],
	});

	const signals = ['SIGINT', 'SIGTERM'] as const;

	const previous = new Map(signals.map((signal) => [signal, new Set(process.listeners(signal))]));

	const exit = Promise.withResolvers<number>();

	const mockExit = spyOn(process, 'exit').mockImplementation((code) => {
		exit.resolve(Number(code));

		return undefined as never;
	});

	try {
		const boot = await serveApplication(() =>
			app.createAppServer({
				server: { port: 0, native: { hostname: '127.0.0.1' } },
				onConstructed: (owner) => {
					owners.push(owner);
				},
			}),
		);

		const listener = process
			.listeners('SIGTERM')
			.find((item) => ![...defined(previous.get('SIGTERM'))].some((old) => old === item));

		ok(listener, 'Expected a new SIGTERM listener');
		listener('SIGTERM');
		expect(await exit.promise).toBe(1);
		expect((await boot.application.completion).successful).toBe(false);
	} finally {
		mockExit.mockRestore();

		for (const signal of signals) {
			for (const listener of process.listeners(signal)) {
				if (!previous.get(signal)?.has(listener)) {
					process.off(signal, listener);
				}
			}
		}
	}
});

test('entrypoint rejects non-HTTP startup after closing its owner', async () => {
	const { serveApplication } = await import('../../src/bootstrap/application');

	const { app } = await fixture();

	let owner: Application | undefined;

	await expect(
		serveApplication(() =>
			app.createApp({
				onConstructed: (value) => {
					owner = value;
					owners.push(value);
				},
			}),
		),
	).rejects.toThrow('HTTP transport did not start');
	ok(owner, 'Expected the application owner to be constructed');
	expect((await owner.completion).successful).toBe(true);
});

test('worker composition owns its configured Redis transport', async () => {
	const { app } = await fixture();

	process.env.REDIS_URL = original.REDIS_URL ?? 'redis://redis:6379';
	const boot = await app.bootstrapApp({
		mode: 'worker',
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	expect(boot.worker).toBeDefined();
	// queue:work boots this mode: its transport reports the owned worker's outage metrics.
	expect(boot.worker?.connectionMetrics()).toEqual({ outages: 0, unavailable: false });
	expect((await boot.application.stop({ reason: 'TEST_DONE' })).successful).toBe(true);
});

test('a consumer binding failure after startup still closes every application resource', async () => {
	const { root, app } = await fixture();

	await mkdir(join(root, 'src/modules/failure'), { recursive: true });
	await writeFile(
		join(root, 'src/modules/failure/index.ts'),
		`import {CORE_QUEUE_TOKEN} from ${JSON.stringify(join(process.cwd(), 'src/core/contracts/serviceTokens.ts'))};\nexport default {name:"failure",providers:[{name:"failure.provider",register({container}){container.bind(CORE_QUEUE_TOKEN,()=>{throw new Error("consumer binding failed");});}}]};`,
	);
	let started = false;

	let stopped = false;

	let owner: Application | undefined;

	await expect(
		app.createApp({
			onConstructed: (value) => {
				owner = value;
				owners.push(value);
			},
			transports: [
				{
					name: 'test.transport',
					async setup(scope) {
						started = true;
						await scope.acquire({
							name: 'test.resource',
							open: () => ({ ok: true, value: {} }),
							close() {
								stopped = true;
							},
						});
					},
				},
			],
		}),
	).rejects.toThrow('consumer binding failed');
	expect(started).toBe(true);
	expect(stopped).toBe(true);
	ok(owner, 'Expected the application owner to be constructed');
	expect((await owner.completion).successful).toBe(true);
});

test('application auth factories receive no ambient session reader and role-scoped abilities', async () => {
	const { definition } = await fixture();

	let captured: ApplicationAuthOptions | undefined;

	const app = defineApp({
		...definition,
		auth: {
			...definition.auth,
			create: (options) => {
				captured = options;

				return definition.auth.create(options);
			},
		},
	});

	const boot = await app.createApp({
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	ok(captured);
	// Without JWT_SECRET the JWT key is its own per-process key, never the session secret.
	expect(captured.sessionSecret).toBeTruthy();
	expect(captured.jwtSecret).toBeTruthy();
	expect(captured.jwtSecret).not.toBe(captured.sessionSecret);
	// Sessions are read only by an application-supplied guard, never by the framework default.
	expect(
		captured.readSession(
			new Request('http://localhost/', { headers: { cookie: 'test_session=forged' } }),
		),
	).toBeNull();
	const admin = captured.roleAbilities('admin');

	expect(admin).toEqual([...ADMIN_ABILITIES]);
	admin.push('mutated');
	expect(captured.roleAbilities('admin')).toEqual([...ADMIN_ABILITIES]);
	expect(captured.roleAbilities('member')).toEqual([...MEMBER_ABILITIES]);
	expect(captured.roleAbilities('unknown-role')).toEqual([]);
	await boot.application.stop({ reason: 'TEST_DONE' });
});

test("module models and abilities join the application's without central edits", async () => {
	class Note extends defineModel({
		table: 'note',
		fields: { id: field.number(), body: field.string() },
	}) {
		static $fillable = ['body'] as const;
		static $timestamps = false;
	}

	const { definition, database } = await fixture({
		discovery: {
			modules: [
				{
					name: 'notes',
					tableName: 'note',
					cacheTags: ['notes'],
					models: [Note],
					abilities: { member: ['notes:list'], admin: ['notes:delete'] },
				},
			],
		},
	});

	let captured: ApplicationAuthOptions | undefined;

	const app = defineApp({
		...definition,
		auth: {
			...definition.auth,
			create: (options) => {
				captured = options;

				return definition.auth.create(options);
			},
		},
	});

	await connect(database).unsafe('CREATE TABLE note (id SERIAL PRIMARY KEY, body TEXT NOT NULL)');
	const boot = await app.createApp({
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	// The module's model is registered, with the same cache invalidation as an application model.
	const cache = boot.context.dependencies.cache.tags('notes');

	expect(await cache.remember('recent', async () => 'cached', 60_000)).toBe('cached');
	await boot.invoke(
		{ kind: 'command', actor: { kind: 'system', policy: 'test.module-models' } },
		({ database }) =>
			database.transaction((selected) => selected.model(Note).create({ body: 'module' })),
	);
	expect(await cache.remember('recent', async () => 'fresh', 60_000)).toBe('fresh');

	// Member grants reach members and administrators; admin grants administrators only.
	ok(captured);
	expect(captured.roleAbilities('member')).toEqual([...MEMBER_ABILITIES, 'notes:list']);
	expect(captured.roleAbilities('admin')).toEqual([
		...ADMIN_ABILITIES,
		'notes:list',
		'notes:delete',
	]);
	expect(captured.roleAbilities('unknown-role')).toEqual([]);
	expect(captured.abilities.member).toEqual([...MEMBER_ABILITIES, 'notes:list']);
	expect(captured.abilities.admin).toEqual([...ADMIN_ABILITIES, 'notes:list', 'notes:delete']);
});

test.each([
	[
		'a model the application already registers',
		'app-model',
		'Model "Shared" is registered by the application and by module "first"; register it once.',
	],
	[
		'a model two modules register',
		'two-modules',
		'Model "Shared" is registered by module "first" and by module "second"; register it once.',
	],
	[
		'an ability the application already grants',
		'app-ability',
		'Ability "audit:read" of module "first" is already granted by the application\'s role abilities; declare it in one place.',
	],
	[
		'an ability two modules declare',
		'two-abilities',
		'Ability "shared:list" is declared by module "first" and by module "second"; declare it in one place.',
	],
] as const)('a boot refuses %s before any migration', async (_label, conflict, message) => {
	class Shared extends defineModel({ table: 'shared', fields: { id: field.number() } }) {}

	const migrate = mock(async () => {});

	const modules: AppModule[] = [
		{
			name: 'first',
			...(conflict === 'app-model' || conflict === 'two-modules' ? { models: [Shared] } : {}),
			...(conflict === 'app-ability' ? { abilities: { admin: ['audit:read'] } } : {}),
			...(conflict === 'two-abilities' ? { abilities: { member: ['shared:list'] } } : {}),
		},
		{
			name: 'second',
			...(conflict === 'two-modules' ? { models: [Shared] } : {}),
			...(conflict === 'two-abilities' ? { abilities: { admin: ['shared:list'] } } : {}),
		},
	];

	const { app } = await fixture({
		migrate,
		models: conflict === 'app-model' ? [Shared] : [],
		discovery: { modules },
	});

	await expect(app.bootstrapApp({ migrate: true })).rejects.toThrow(message);
	expect(migrate).not.toHaveBeenCalled();
});

/** Account services over the framework's composition, with API tokens and workspace accounts. */
function workspaceAccounts(workspaceGrants?: {
	readonly owner: readonly string[];
	readonly admin: readonly string[];
	readonly member: readonly string[];
}) {
	const accounts = defineAccountDirectory({
		model: class User {} as never,
		tokenModel: class ApiToken {} as never,
		oneTimeTokenModel: class AuthOneTimeToken {} as never,
		rls: true,
		emailLookup: false,
	});

	return (options: ApplicationAuthOptions) =>
		createAccountServices(
			options,
			{
				...defineAuth({ guards: ['api'] }),
				serverViews: false,
				tenantTable: true,
				...(workspaceGrants ? { workspaceGrants } : {}),
			},
			accounts,
		);
}

test("an RLS module's workspace grants reach the workspace roles they name, through route authorization", async () => {
	Object.assign(process.env, { TOKEN_HASH_PEPPER: 'p'.repeat(32), FEATURE_MFA: 'false' });

	const tickets: AppModule = {
		name: 'tickets',
		abilities: { member: ['tickets:list'], workspace: { admin: ['tickets:audit'] } },
		routes: ({ kernel }) => ({
			'/tickets': {
				GET: kernel.route(async () => Response.json({ listed: true }), {
					auth: 'required',
					ability: 'tickets:list',
				}),
			},
			'/tickets/audit': {
				GET: kernel.route(async () => Response.json({ audited: true }), {
					auth: 'required',
					ability: 'tickets:audit',
				}),
			},
		}),
	};

	const { definition } = await fixture({ tenancy: 'rls', discovery: { modules: [tickets] } });

	const create = workspaceAccounts({
		owner: ['workspace:manage'],
		admin: ['workspace:manage'],
		member: [],
	});

	// The bearer credential names the account; each account holds one workspace role.
	const roles = new Map([
		['member', 1],
		['admin', 2],
		['owner', 3],
	] as const);

	const app = defineApp({
		...definition,
		publicTenancy: { resolveTenantId: async () => 7 },
		auth: {
			...definition.auth,
			create(options) {
				const services = create(options);

				return {
					...services,
					metadata: (ports) => ({
						...services.metadata(ports),
						authenticate: async (request) => {
							const role = request.headers.get('authorization')?.slice('Bearer '.length) ?? '';

							const id = roles.get(role as never);

							return id === undefined
								? { status: 'absent', user: null, credentialSource: null }
								: {
										status: 'authenticated',
										user: {
											authVersion: 0,
											id,
											role: 'member',
											isActive: true,
											mfaEnabled: true,
											emailVerifiedAt: new Date(),
											abilities: ['tickets:list', 'tickets:audit'],
										},
										credentialSource: 'bearer',
									};
						},
						memberships: async (user) => [
							{
								organization_id: 7,
								role: [...roles].find(([, id]) => id === user.id)?.[0] ?? 'member',
							},
						],
						tenant: async (id) => ({ id, slug: `tenant-${id}` }),
					}),
				};
			},
		},
	});

	const boot = await app.createAppServer({
		migrate: false,
		server: { port: 0, native: { hostname: '127.0.0.1' } },
		onConstructed(owner) {
			owners.push(owner);
		},
	});

	const visit = async (path: string, role: string) =>
		(
			await fetch(new URL(path, defined(boot.server).url), {
				headers: { host: 'tenant.example.test', authorization: `Bearer ${role}` },
			})
		).status;

	// The module's member grant reaches every workspace role; its workspace admin grant reaches
	// workspace administrators and owners, and is denied to a workspace member.
	for (const role of ['member', 'admin', 'owner']) {
		expect(await visit('/tickets', role)).toBe(200);
	}

	expect(await visit('/tickets/audit', 'member')).toBe(403);
	expect(await visit('/tickets/audit', 'admin')).toBe(200);
	expect(await visit('/tickets/audit', 'owner')).toBe(200);
});

test.each([
	[
		'workspace abilities in an application without workspaces',
		'none',
		{ workspace: { admin: ['tickets:audit'] } },
		undefined,
		'Module "tickets" grants workspace abilities, but the application\'s tenancy is none; workspace roles exist only in RLS applications.',
	],
	[
		"a workspace ability the application's workspace grants hold",
		'rls',
		{ workspace: { admin: ['workspace:manage'] } },
		{ owner: ['workspace:manage'], admin: ['workspace:manage'], member: [] },
		'Ability "workspace:manage" is granted by a module and by the application\'s workspace grants; declare it in one place.',
	],
	[
		'workspace abilities in an application without workspace accounts',
		'rls',
		{ workspace: { owner: ['tickets:transfer'] } },
		undefined,
		'Modules grant workspace abilities, but the application defines no workspace grants',
	],
	[
		'a workspace grant for the member role',
		'rls',
		{ workspace: { member: ['tickets:list'] } },
		{ owner: [], admin: [], member: [] },
		'workspace "member" is not admin or owner',
	],
	[
		'a workspace wildcard',
		'rls',
		{ workspace: { admin: ['*'] } },
		{ owner: [], admin: [], member: [] },
		'workspace.admin must list individual ability names',
	],
] as const)(
	'a boot refuses %s before any migration',
	async (_label, tenancy, abilities, workspaceGrants, message) => {
		Object.assign(process.env, { TOKEN_HASH_PEPPER: 'p'.repeat(32), FEATURE_MFA: 'false' });

		const migrate = mock(async () => {});

		const { app } = await fixture({
			migrate,
			tenancy,
			discovery: { modules: [{ name: 'tickets', abilities: abilities as never }] },
			...(tenancy === 'rls'
				? {
						auth: {
							token: createServiceToken<ApplicationAuthServices>('fixture.workspace-auth'),
							create: workspaceAccounts(workspaceGrants),
						},
					}
				: {}),
		});

		await expect(app.bootstrapApp({ migrate: true })).rejects.toThrow(message);
		expect(migrate).not.toHaveBeenCalled();
	},
);

const BOOT_MODES = ['http', 'command', 'worker', 'outbox-worker'] as const;

test.each(BOOT_MODES)(
	"a boot in %s mode refuses a module's platform admin grant in an application with workspace grants",
	async (mode) => {
		Object.assign(process.env, { TOKEN_HASH_PEPPER: 'p'.repeat(32), FEATURE_MFA: 'false' });

		const migrate = mock(async () => {});

		const { app } = await fixture({
			migrate,
			tenancy: 'rls',
			discovery: {
				modules: [
					{ name: 'notes', abilities: { member: ['notes:list'] } },
					{ name: 'tickets', abilities: { admin: ['tickets:purge'], member: ['tickets:list'] } },
				],
			},
			auth: {
				token: createServiceToken<ApplicationAuthServices>('fixture.workspace-auth'),
				create: workspaceAccounts({ owner: ['workspace:manage'], admin: [], member: [] }),
			},
		});

		// A worker boot needs Redis configured before it composes anything.
		process.env.REDIS_URL = original.REDIS_URL ?? 'redis://redis:6379';
		await expect(app.bootstrapApp({ mode, migrate: true })).rejects.toThrow(
			'Module "tickets" grants "tickets:purge" to the platform admin role, but the application uses workspace grants, so no workspace request carries them. Declare them under abilities.workspace.admin (workspace administrators and owners) or abilities.workspace.owner (owners only).',
		);
		expect(migrate).not.toHaveBeenCalled();
	},
);

test.each(
	BOOT_MODES.flatMap(
		(mode) =>
			[
				[mode, 'an RLS application without workspace grants', 'rls'],
				[mode, 'an application without tenancy', 'none'],
			] as const,
	),
)(
	"a boot in %s mode keeps a module's platform admin grant in %s, where the admin role receives it",
	async (mode, _label, tenancy) => {
		Object.assign(process.env, { TOKEN_HASH_PEPPER: 'p'.repeat(32), FEATURE_MFA: 'false' });

		const migrate = mock(async () => {});

		let accepted: ApplicationAuthOptions | undefined;

		// The account services compose (and so accept the grant); the boot then stops before any
		// connection, so each mode is checked without its transport.
		const { app } = await fixture({
			migrate,
			tenancy,
			discovery: {
				modules: [{ name: 'tickets', abilities: { admin: ['tickets:purge'] } }],
			},
			auth: {
				token: createServiceToken<ApplicationAuthServices>('fixture.platform-auth'),
				create(options) {
					workspaceAccounts()(options);
					accepted = options;

					throw new Error('Composed: stop the boot here.');
				},
			},
		});

		// A worker boot needs Redis configured before it composes anything.
		process.env.REDIS_URL = original.REDIS_URL ?? 'redis://redis:6379';
		await expect(app.bootstrapApp({ mode, migrate: true })).rejects.toThrow(
			'Composed: stop the boot here.',
		);
		expect(accepted?.moduleAdminGrants).toEqual([
			{ module: 'tickets', abilities: ['tickets:purge'] },
		]);
		expect(accepted?.roleAbilities('admin')).toContain('tickets:purge');
		expect(accepted?.roleAbilities('member')).not.toContain('tickets:purge');
		expect(migrate).not.toHaveBeenCalled();
	},
);

test('plain application route handlers run inside the HTTP kernel with request ports', async () => {
	let received: BusinessRequestPorts | undefined;

	const { app } = await fixture({
		routes: () => ({
			'/plain': (_request: Request, ports?: BusinessRequestPorts) => {
				received = ports;

				return new Response('plain');
			},
		}),
	});

	const boot = await app.createAppServer({
		server: { port: 0, native: { hostname: '127.0.0.1' } },
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	ok(boot.server);
	const response = await fetch(new URL('/plain', boot.server.url));

	expect(response.status).toBe(200);
	expect(await response.text()).toBe('plain');
	expect(received).toBeDefined();
	expect(response.headers.get('x-request-id')).toBeTruthy();
	expect((await boot.application.stop({ reason: 'TEST_DONE' })).successful).toBe(true);
});

redisTest('worker mode runs Redis jobs through the application queue services', async () => {
	const handled: unknown[] = [];

	class WorkerJob extends Job {
		static override readonly jobName = 'define-app.worker';

		async handle(payload: { id?: number; fail?: boolean }) {
			if (payload.fail) {
				throw new Error('worker job failure sentinel');
			}

			handled.push(payload);
		}
	}

	const { app, database } = await fixture({
		createContextProviders: () => [
			{
				name: 'fixture.worker-job',
				register({ container }) {
					container
						.resolve(QUEUE_JOB_REGISTRY_TOKEN)
						.register(WorkerJob.jobName, () => new WorkerJob());
				},
			},
		],
	});

	await connect(database).unsafe(failedJobSchema);

	const prefix = `define-app-worker-${crypto.randomUUID()}`;

	const redisUrl = original.REDIS_URL ?? 'redis://127.0.0.1:6379';

	Object.assign(process.env, {
		REDIS_URL: redisUrl,
		QUEUE_DRIVER: 'redis',
		APP_KEY_PREFIX: prefix,
		QUEUE_MAX_ATTEMPTS: '1',
		QUEUE_BACKOFF_MS: '0',
	});

	const client = new RedisClient(redisUrl);

	const boot = await app.bootstrapApp({
		migrate: false,
		mode: 'worker',
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	try {
		const worker = boot.worker;

		ok(worker);
		await boot.queue.dispatch(new WorkerJob(), { id: 1 });
		expect(await bounded(worker.processNext(), 'worker job')).toBe(true);
		expect(handled).toEqual([{ id: 1 }]);

		await boot.queue.dispatch(new WorkerJob(), { fail: true });
		expect(await bounded(worker.processNext(), 'failing worker job')).toBe(true);
		const failures = await boot.queueServices.listRecent();

		expect(failures).toHaveLength(1);
		expect(failures[0]?.job_name).toBe(WorkerJob.jobName);
		expect(failures[0]?.exception).toContain('worker job failure sentinel');

		const stream = `${prefix}:queue:default:stream`;

		const expiredId = `${stream}/${crypto.randomUUID()}`;

		await client.send('XADD', [
			stream,
			'*',
			'payload',
			JSON.stringify({
				name: WorkerJob.jobName,
				payload: { id: 2 },
				jobId: expiredId,
				attempts: 0,
				deadlineAtMs: 1,
			}),
		]);
		expect(await bounded(worker.processNext(), 'expired owned worker job')).toBe(true);
		expect(handled).toEqual([{ id: 1 }]);
		const terminalFailures = await boot.queueServices.listRecent();

		expect(terminalFailures).toHaveLength(2);
		expect(terminalFailures).toContainEqual(
			expect.objectContaining({
				job_id: expiredId,
				exception: 'Streams job deadline exceeded',
				payload: { id: 2 },
			}),
		);
		expect(await client.send('XLEN', [stream])).toBe(0);

		// Deadlines and cancellation through the application's own keys, which this worker reads.
		const control = boot.queueCapabilities.controller;

		ok(control);
		const cancelledId = await control.enqueue(new WorkerJob(), { id: 3 }, { cancellable: true });

		expect(cancelledId.startsWith(`${stream}/`)).toBe(true);
		expect(await control.cancel(cancelledId)).toBe(true);
		expect(await bounded(worker.processNext(), 'cancelled owned worker job')).toBe(true);

		const deadlineId = await control.enqueue(new WorkerJob(), { id: 4 }, { timeoutMs: 60_000 });

		expect(deadlineId.startsWith(`${stream}/`)).toBe(true);
		expect(await bounded(worker.processNext(), 'deadline-bearing owned worker job')).toBe(true);
		expect(handled).toEqual([{ id: 1 }, { id: 4 }]);
		expect(await boot.queueServices.listRecent()).toContainEqual(
			expect.objectContaining({
				job_id: cancelledId,
				exception: 'Streams job cancelled',
				payload: { id: 3 },
			}),
		);
		expect(await client.send('XLEN', [stream])).toBe(0);

		expect((await boot.application.stop({ reason: 'TEST_DONE' })).successful).toBe(true);
	} finally {
		const keys = (await client.send('KEYS', [`${prefix}*`])) as string[];

		if (keys.length) {
			await client.send('DEL', keys);
		}

		client.close();
	}
});

redisTest('queue:retry on a Redis command boot replays under the stored identity', async () => {
	class RetryJob extends Job {
		static override readonly jobName = 'define-app.redis-retry';

		async handle() {}
	}

	const { app, database } = await fixture({
		createContextProviders: () => [
			{
				name: 'fixture.redis-retry-job',
				register({ container }) {
					container
						.resolve(QUEUE_JOB_REGISTRY_TOKEN)
						.register(RetryJob.jobName, () => new RetryJob());
				},
			},
		],
	});

	await connect(database).unsafe(failedJobSchema);

	const prefix = `define-app-retry-${crypto.randomUUID()}`;

	const redisUrl = original.REDIS_URL ?? 'redis://127.0.0.1:6379';

	Object.assign(process.env, {
		REDIS_URL: redisUrl,
		QUEUE_DRIVER: 'redis',
		APP_KEY_PREFIX: prefix,
	});

	const client = new RedisClient(redisUrl);

	const stream = `${prefix}:queue:default:stream`;

	try {
		const boot = await app.bootstrapApp({
			migrate: false,
			mode: 'command',
			onConstructed: (owner) => {
				owners.push(owner);
			},
		});

		const identity = `${stream}/${crypto.randomUUID()}`;

		const withIdentity = await boot.queueServices.recordFailure({
			jobName: RetryJob.jobName,
			jobId: identity,
			payload: { id: 1 },
			exception: 'fixture failure',
		});

		// Each command stops the application it booted; this one stays up for the second command.
		const shared = { ...boot, application: { stop: async () => ({ successful: true }) } };

		const output = captureConsole();

		try {
			await queueRetryCommand(String(withIdentity.id), () => shared as never);
			expect(output.logs).toEqual([`Enqueued failed job #${withIdentity.id}.`]);
		} finally {
			output.restore();
		}

		expect(await boot.queueServices.listRecent()).toEqual([]);
		const entries = (await client.send('XRANGE', [stream, '-', '+'])) as [string, string[]][];

		const envelopes = entries.map(([, fields]) => JSON.parse(fields[1] ?? '{}'));

		expect(envelopes).toHaveLength(1);
		expect(envelopes[0]).toMatchObject({
			name: RetryJob.jobName,
			jobId: identity,
			payload: { id: 1 },
		});
		expect((await boot.application.stop({ reason: 'TEST_DONE' })).successful).toBe(true);
	} finally {
		const keys = (await client.send('KEYS', [`${prefix}*`])) as string[];

		if (keys.length) {
			await client.send('DEL', keys);
		}

		client.close();
	}
});

test.each(['default', 'replacement'] as const)(
	'module controllers dispatch through typed API and web services using the %s queue',
	async (selection) => {
		const handled: number[] = [];

		let defaultCloses = 0;

		let replacementCloses = 0;

		let replacementDispatches = 0;

		class ControllerJob extends Job<{ id: number }> {
			static override readonly jobName = 'controller.queue-services';

			async handle(payload: { id: number }) {
				handled.push(payload.id);
			}
		}

		const replacement: QueueDispatcher & { close(): void | Promise<void> } = {
			async dispatch(job, payload) {
				expect(this).toBe(replacement);
				replacementDispatches++;
				await job.handle(payload);
			},
			async close() {
				expect(this).toBe(replacement);
				replacementCloses++;
			},
		};

		// Controllers need only their public services; no token or container reaches the action.
		class DispatchController {
			constructor(private readonly services: ModuleServices) {}

			submit = async (): Promise<Response> => {
				await this.services.queue.dispatch(new ControllerJob(), { id: 7 });

				return Response.json({ queued: true });
			};
		}

		const module: AppModule = {
			name: 'controller.services',
			routes(context) {
				const controller = new DispatchController(context.services);

				return {
					'/queued': context.kernel.route(controller.submit, {
						auth: 'public-read',
						allowAnonymous: true,
					}),
				};
			},
			webRoutes(context) {
				const controller = new DispatchController(context.services);

				return { '/queued-web': context.kernel.route(controller.submit, { surface: 'web' }) };
			},
		};

		const { app } = await fixture({
			frontend: 'react',
			renderPage: () => '<main>fixture</main>',
			routes: (dependencies) =>
				buildApplicationRoutes(dependencies, [module], { frontend: 'react' }),
			providers: [
				defineProvider({
					name: 'fixture.queue-owner',
					setup(scope) {
						const owner = scope.resolve(APPLICATION_QUEUE);

						const close = owner.close?.bind(owner);

						owner.close = () => {
							defaultCloses++;

							return close?.();
						};
					},
				}),
			],
			createContextProviders: () => [
				{
					name: 'fixture.controller-queue',
					register({ container }) {
						container
							.resolve(QUEUE_JOB_REGISTRY_TOKEN)
							.register(ControllerJob.jobName, () => new ControllerJob());

						if (selection === 'replacement') {
							container.set(CORE_QUEUE_TOKEN, replacement);
						}
					},
				},
			],
		});

		const boot = await app.createAppServer({
			server: { port: 0, native: { hostname: '127.0.0.1' } },
			onConstructed(owner) {
				owners.push(owner);
			},
		});

		try {
			ok(boot.server);
			for (const path of ['/queued', '/queued-web']) {
				const response = await fetch(new URL(path, boot.server.url));

				expect(response.status).toBe(200);
				expect(await response.json()).toEqual({ queued: true });
			}

			expect(handled).toEqual([7, 7]);
			expect(replacementDispatches).toBe(selection === 'replacement' ? 2 : 0);

			const result = await boot.application.stop();

			expect(result.successful).toBe(true);
			expect(defaultCloses).toBe(1);
			expect(replacementCloses).toBe(0);
			expect(await boot.application.stop()).toBe(result);
			await boot.context.dispose();
			expect(defaultCloses).toBe(1);
			expect(replacementCloses).toBe(0);
		} finally {
			if (selection === 'replacement') {
				await replacement.close?.();
				expect(replacementCloses).toBe(1);
			}
		}
	},
);

test('an externally owned queue replacement stays caller-managed after provider failure', async () => {
	let closes = 0;

	const replacement: QueueDispatcher & { close(): void | Promise<void> } = {
		async dispatch() {},
		close() {
			closes++;
		},
	};

	const failure = new Error('later provider failed');

	const { app } = await fixture({
		createContextProviders: () => [
			{
				name: 'fixture.queue-replacement-failure',
				register({ container }) {
					container.set(CORE_QUEUE_TOKEN, replacement);
					throw failure;
				},
			},
		],
	});

	await expect(
		app.createApp({
			onConstructed(owner) {
				owners.push(owner);
			},
		}),
	).rejects.toThrow(failure.message);
	expect(closes).toBe(0);
	await replacement.close?.();
	expect(closes).toBe(1);
});

test('exposing the managed queue itself never creates a second shutdown owner', async () => {
	let closes = 0;

	let queue: ApplicationQueue | undefined;

	const { app } = await fixture({
		providers: [
			defineProvider({
				name: 'fixture.managed-queue',
				setup(scope) {
					queue = scope.resolve(APPLICATION_QUEUE);
					const close = queue.close?.bind(queue);

					queue.close = () => {
						closes++;

						return close?.();
					};
				},
			}),
		],
		createContextProviders: () => [
			{
				name: 'fixture.select-managed-queue',
				register({ container }) {
					ok(queue);
					container.set(CORE_QUEUE_TOKEN, queue);
				},
			},
		],
	});

	const boot = await app.createApp({
		onConstructed(owner) {
			owners.push(owner);
		},
	});

	if (!queue) {
		throw new Error('Queue replacement was not installed.');
	}

	expect(boot.queue).toBe(queue);
	expect((await boot.application.stop()).successful).toBe(true);
	expect(closes).toBe(1);
});

test('application policy registration snapshots its map and shares authorization with modules', async () => {
	class NotePolicy extends Policy {
		override viewAny() {
			return true;
		}
	}

	const policies = { notes: new NotePolicy() };

	const { root, app } = await fixture({
		policies,
		routes: (dependencies) => {
			const kernel = createHttpKernel(dependencies);

			return {
				'/notes': kernel.route(async () => new Response('visible'), {
					policy: { resource: policyResource(policies, 'notes'), action: 'viewAny' },
				}),
				'/denied': kernel.route(async () => new Response('unreachable'), {
					policy: { resource: 'notes', action: 'create' },
				}),
				'/module': kernel.route(async () => new Response('module'), {
					policy: { resource: 'module', action: 'viewAny' },
				}),
			};
		},
	});

	// Changing the caller's map after defineApp cannot replace a captured authorization decision.
	policies.notes = new (class extends NotePolicy {
		override viewAny() {
			return false;
		}
	})();
	await mkdir(join(root, 'src/modules/policy'), { recursive: true });
	await writeFile(
		join(root, 'src/modules/policy/index.ts'),
		`import {Policy} from ${JSON.stringify(join(process.cwd(), 'src/core/auth/policy.ts'))};
export default {name:"module-policy",policies:{module:new class extends Policy {viewAny(){return true;}}()}};`,
	);
	const boot = await app.createAppServer({
		server: { port: 0, native: { hostname: '127.0.0.1' } },
		onConstructed(owner) {
			owners.push(owner);
		},
	});

	ok(boot.server);
	for (const [path, status] of [
		['/notes', 200],
		['/denied', 403],
		['/module', 200],
	] as const) {
		const response = await fetch(new URL(path, boot.server.url));

		expect(response.status).toBe(status);
		await response.text();
	}

	expect((await boot.application.stop()).successful).toBe(true);
});

test.each(['application-module', 'module-module'] as const)(
	'policy registration rejects a duplicate %s resource before transport startup',
	async (collision) => {
		const { root, app } = await fixture({
			policies:
				collision === 'application-module' ? { notes: new (class extends Policy {})() } : {},
		});

		for (const name of collision === 'module-module' ? ['first', 'second'] : ['first']) {
			await mkdir(join(root, 'src/modules', name), { recursive: true });
			await writeFile(
				join(root, 'src/modules', name, 'index.ts'),
				`import {Policy} from ${JSON.stringify(join(process.cwd(), 'src/core/auth/policy.ts'))};
export default {name:"${name}",policies:{notes:new class extends Policy {}()}};`,
			);
		}

		let transported = false;

		await expect(
			app.createApp({
				onConstructed(owner) {
					owners.push(owner);
				},
				transports: [
					{
						name: 'fixture.policy',
						setup() {
							transported = true;
						},
					},
				],
			}),
		).rejects.toThrow('Policy resource "notes" is already registered.');
		expect(transported).toBe(false);
	},
);

test('explicit empty discovery lists admit an application without directory scans', async () => {
	const discovery: NonNullable<AppDefinition<ApplicationAuthServices>['discovery']> = {
		modules: [],
		jobs: [],
		listeners: [],
	};

	const { root, app } = await fixture({ discovery });

	for (const [directory, name] of [
		['src/modules/poison', 'index.ts'],
		['src/jobs', 'poison.ts'],
		['src/listeners', 'poison.ts'],
	] as const) {
		await mkdir(join(root, directory), { recursive: true });
		await writeFile(join(root, directory, name), 'throw new Error("discovery must not run");');
	}

	const scanner = spyOn(fs, 'readdir');

	try {
		const boot = await app.bootstrapApp({
			mode: 'command',
			onConstructed(owner) {
				owners.push(owner);
			},
		});

		expect(scanner).not.toHaveBeenCalled();
		expect(boot.registry.names()).not.toContain('poison');
		expect((await boot.application.stop()).successful).toBe(true);
	} finally {
		scanner.mockRestore();
	}
});

test('boot owns filtered HTTP and command logs through flush and explicit sink closure', async () => {
	const { definition } = await fixture({
		routes: (dependencies) => ({
			'/log-probe': createHttpKernel(dependencies).route(async () => {
				await Promise.resolve();
				appLogger.debug('filtered request');
				appLogger.warn('request warning');

				return new Response('ok');
			}),
		}),
	});

	const lines: string[] = [];

	let closed = 0;

	const environment = { ...process.env, LOG_LEVEL: 'info' };

	const boot = await defineApp(definition).createAppServer({
		environment,
		server: { port: 0, native: { hostname: '127.0.0.1' } },
		logging: {
			sink: {
				write(line) {
					lines.push(line);
				},
				close() {
					closed++;
				},
			},
			closeSink: true,
		},
	});

	owners.push(boot.application);
	environment.LOG_LEVEL = 'debug';
	ok(boot.server);
	const querySecret = 'fixture-query-redaction-marker';

	expect(
		(
			await fetch(new URL(`/log-probe?secret=${querySecret}`, boot.server.url), {
				headers: { 'x-request-id': 'boot-log-request' },
			})
		).status,
	).toBe(200);
	await boot.invoke({ kind: 'command' }, async () => {
		appLogger.debug('filtered command');
		appLogger.error('command failure', { error: new Error('development diagnostic') });
	});
	expect((await boot.application.stop()).successful).toBe(true);
	expect(boot.config.logLevel).toBe('info');
	expect(lines.map((line) => JSON.parse(line).message)).toEqual([
		'request warning',
		'HTTP request completed',
		'command failure',
	]);
	expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
		requestId: 'boot-log-request',
		route: '/log-probe',
		tenantId: 1,
	});
	expect(JSON.parse(lines[1] ?? '{}').tenantId).toBe(1);
	expect(lines.join('')).not.toContain(querySecret);
	expect(closed).toBe(1);
});

test('an application without an account directory has no account commands', async () => {
	const { app } = await fixture();

	expect(app.accountCommands).toBeUndefined();
});

test('account commands provision the first admin and rotate its email through a command boot', async () => {
	const { definition, database } = await fixture();

	const connection = connect(database);

	await connection.unsafe(`CREATE TABLE users (
		id SERIAL PRIMARY KEY,
		name TEXT NOT NULL,
		email TEXT NOT NULL,
		email_lookup TEXT UNIQUE,
		password TEXT NOT NULL,
		is_admin BOOLEAN NOT NULL DEFAULT FALSE
	)`);
	await connection.unsafe(
		'CREATE TABLE initial_admin_provisioning (id INTEGER PRIMARY KEY, email TEXT)',
	);
	await createFieldEncryptionRotationMigration('rotation').up(connection as never);
	const keys = { old: '11'.repeat(32), new: '22'.repeat(32) };

	const keyring = (activeKeyId: 'old' | 'new') =>
		JSON.stringify({ version: 2, activeKeyId, encryptionKeys: keys, lookupKey: 'f1'.repeat(32) });

	const accounts = defineAccountDirectory({
		model: class User {} as never,
		oneTimeTokenModel: class AuthOneTimeToken {} as never,
		rls: false,
		emailLookup: true,
	});

	// Without the claim table the application can rotate but never provisions an admin.
	const rotationOnly = defineApp({ ...definition, auth: { ...definition.auth, accounts } });

	expect(rotationOnly.accountCommands?.provisionInitialAdmin).toBeUndefined();
	expect(rotationOnly.accountCommands?.rotateEncryption).toBeFunction();
	const { accountCommands } = defineApp({
		...definition,
		auth: { ...definition.auth, accounts, initialAdmin: true },
	});

	ok(accountCommands?.provisionInitialAdmin);
	expect(accountCommands.tenantRequired).toBe(false);
	await accountCommands.provisionInitialAdmin(
		{ email: 'Owner@Example.TEST', name: 'Owner', password: 'Provision!Password123' },
		{ ...process.env, KMS_ENCRYPTION_KEYRING: keyring('old') },
	);
	const [stored] = await connection.unsafe<{ email: string; is_admin: boolean }[]>(
		'SELECT email, is_admin FROM users',
	);

	expect(stored?.is_admin).toBe(true);
	expect(stored?.email).not.toContain('owner@example.test');

	const rotated = { ...process.env, KMS_ENCRYPTION_KEYRING: keyring('new') };

	expect(await accountCommands.rotateEncryption(rotated)).toBe(1);
	const [current] = await connection.unsafe<{ email: string }[]>('SELECT email FROM users');

	expect(current?.email).not.toBe(stored?.email);
	// A rerun finds every row current and rewrites nothing.
	expect(await accountCommands.rotateEncryption(rotated)).toBe(0);
	// The one-time claim row refuses a second provisioning before it reads any account.
	await expect(
		accountCommands.provisionInitialAdmin(
			{ email: 'second@example.test', name: 'Second', password: 'Provision!Password123' },
			rotated,
		),
	).rejects.toThrow('The one-time initial admin has already been provisioned.');
	expect((await connection.unsafe('SELECT id FROM users')).length).toBe(1);
});
