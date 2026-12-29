import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { ok } from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { RedisClient, SQL } from 'bun';

import type { AppModule, ModuleServices } from '#bootstrap/contracts';
import { HEALTH_PROBES_TOKEN } from '#bootstrap/health';
import { defineDurableListener, defineModelListener, defineObserver } from '#bootstrap/listeners';
import { defineRoutes, get, view } from '#bootstrap/routes';
import { queueRetryCommand } from '#cli/queueFailed';
import { Policy, type PolicyClass } from '#core/auth/policy';
import { hashApiToken } from '#core/auth/tokenHash';
import { EnvValidationError } from '#core/config/envSchema';
import type { Application } from '#core/contracts/application';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '#core/contracts/executionOwnership';
import {
	CORE_FAILED_JOB_REPLAYER_TOKEN,
	CORE_WORKSPACE_SELECTION_TOKEN,
	QUEUE_TOKEN,
} from '#core/contracts/serviceTokens';
import {
	aliasService,
	resourceService,
	service,
	type ServiceDeclaration,
	valueService,
} from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import { DB } from '#core/database/model';
import { defineModel, field } from '#core/database/modelAuthoring';
import { BadRequestError } from '#core/errors/http';
import { currentRequestMeta } from '#core/http/requestMetaContext';
import { appLogger } from '#core/logging/logger';
import {
	type ApplicationQueue,
	Job,
	type JobContext,
	type QueueDispatcher,
} from '#core/queue/index';
import { createQueueHandoff } from '#core/queue/queueHandoff';
import { createSystemQueueServices } from '#core/queue/queueServices';
import type { FailedJobRecord } from '#core/queue/types';
import { currentWorkspace, type WorkspaceContext } from '#core/workspace/workspaceContext';

import type { BootstrapOptions } from '../../src/bootstrap/application/boot';
import { composeApplication } from '../../src/bootstrap/application/compose';
import type {
	ApplicationInput,
	ApplicationWorkspaces,
} from '../../src/bootstrap/application/definition';
import { APPLICATION_QUEUE } from '../../src/bootstrap/application/services';
import { ENVIRONMENT_TOKEN, OUTBOX_TOKEN, URL_TOKEN } from '../../src/bootstrap/applicationTokens';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { APPLICATION_SETTINGS } from '../../src/bootstrap/config';
import { bounded } from '../fixtures/applicationOwnershipSupport';
import { defined } from '../helpers/defined';
import { createAccountSchema, createAccountTables } from '../helpers/definedApplication';
import { User } from '../helpers/definedUser';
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
import { pageRoot } from '../helpers/pageRoot';
import { ensurePostgresAppRole } from '../helpers/postgresAppRole';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { captureConsole } from '../unit/cli/helpers';

const roots: string[] = [];

const owners: Application[] = [];

const databases: IsolatedPostgres[] = [];

const connections: SQL[] = [];

const operationsRoles: Awaited<ReturnType<typeof createOperationsRole>>[] = [];

const runtimeRoles = new Map<string, string>();

const workspaceConnections = new WeakMap<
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
	const cached = workspaceConnections.get(database);

	if (cached) {
		return cached;
	}

	const runtime = await restrictedRuntime(database);

	const operations = await createOperationsRole(database.url);

	operationsRoles.push(operations);
	const configuration = { ...runtime, operationsUrl: operations.url };

	workspaceConnections.set(database, configuration);

	return configuration;
}

const original = { ...process.env };

/** Values every production boot needs so the checks under test are reached. */
const PRODUCTION_BASELINE = {
	API_TOKEN_DEFAULT_EXPIRY_DAYS: '30',
	TOKEN_HASH_PEPPER: 'p'.repeat(32),
	MAIL_DRIVER: 'smtp',
	CACHE_DRIVER: 'array',
	QUEUE_DRIVER: 'sync',
	STORAGE_DRIVER: 'local',
	MAIL_HOST: 'smtp.example.test',
	MAIL_FROM: 'noreply@example.test',
} as const;

/** A connection string for a database that is never opened: only configuration reads it. */
function unopenedUrl(name: string): string {
	return `postgres://strata@127.0.0.1:1/${name}`;
}

/** Points the application at a server that never answers: a boot that opens it fails otherwise. */
function unopenDatabases() {
	process.env.DATABASE_URL = UNOPENED_POSTGRES.url;

	if (process.env.OPERATIONS_DATABASE_URL) {
		process.env.OPERATIONS_DATABASE_URL = UNOPENED_POSTGRES.url.replace('strata@', 'operations@');
	}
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
async function fixture(overrides: Partial<ApplicationInput> = {}, folder?: string) {
	const database = await provision();

	const rls = overrides.workspaces ? await rlsConfiguration(database) : undefined;

	const root = folder ?? (await mkdtemp(join(tmpdir(), 'strata-app-definition-')));

	roots.push(root);
	for (const key of [
		'APP_DATABASE_URL',
		'DATABASE_URL',
		'MIGRATION_DATABASE_URL',
		'OPERATIONS_DATABASE_URL',
		'RLS_TEST_DATABASE_URL',
		'FRONTEND_MODE',
		'REDIS_URL',
	]) {
		delete process.env[key];
	}

	Object.assign(process.env, {
		DATABASE_URL: rls?.connection.url ?? database.url,
		...(rls ? { OPERATIONS_DATABASE_URL: rls.operationsUrl } : {}),
		APP_ENV: 'development',
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		SESSION_SECRET: 'test-application-secret-of-sufficient-length',
		SIGNED_URL_SECRET: 'test-application-signed-secret-of-sufficient-length',
		APP_URL: 'http://localhost:3000',
	});
	const definition: ApplicationInput = { name: 'test', ...overrides };

	return {
		root,
		definition,
		app: composeApplication(definition, { root }),
		database,
		operationsUrl: rls?.operationsUrl,
	};
}

const TOKEN_PEPPER = 'fixture-token-pepper-of-sufficient-length';

/**
 * Store an account with both forms of assurance and return an API token for `abilities`.
 * Boots accept it with TOKEN_HASH_PEPPER set to TOKEN_PEPPER.
 */
async function issueToken(
	owner: SQL,
	account: {
		readonly abilities: readonly string[];
		readonly admin?: boolean;
		readonly workspace?: { readonly id: number; readonly role: string };
	},
): Promise<string> {
	const token = crypto.randomUUID();

	const { workspace } = account;

	const [user] = await owner.unsafe<{ id: number }[]>(
		`INSERT INTO users (name, email, email_lookup, password, is_admin, mfa_enabled, email_verified_at)
		VALUES ('Account', $1, $1, 'unused', $2, TRUE, NOW()) RETURNING id`,
		[`${token}@example.test`, account.admin === true],
	);

	const id = defined(user).id;

	if (workspace) {
		await owner.unsafe(
			"INSERT INTO workspace_memberships (workspace_id, user_id, role, status) VALUES ($1, $2, $3, 'active')",
			[workspace.id, id, workspace.role],
		);
	}

	await owner.unsafe(
		`INSERT INTO api_tokens (user_id, name, token_hash, abilities, expires_at${workspace ? ', workspace_id' : ''})
		VALUES ($1, 'fixture', $2, $3, NOW() + INTERVAL '1 hour'${workspace ? ', $4' : ''})`,
		[
			id,
			hashApiToken(token, TOKEN_PEPPER),
			JSON.stringify(account.abilities),
			...(workspace ? [workspace.id] : []),
		],
	);

	return token;
}

/** Answers the workspace a request reached. */
const WORKSPACE_ROUTE = {
	api: defineRoutes({ workspace: get('/workspace', ({ workspace }) => ({ workspace })) }),
};

/** The environment in which a boot may replace services, with `database` as the test database. */
function testDatabaseEnvironment(database: IsolatedPostgres) {
	return {
		...process.env,
		APP_ENV: 'test',
		APP_DATABASE_URL: database.url,
		TEST_DATABASE_URL: database.url,
	};
}

/** The environment in which the owner of `database` changes its schema. */
const migrationEnvironment = (database: IsolatedPostgres) => ({
	...process.env,
	MIGRATION_DATABASE_URL: database.url,
});

/** Creates the outbox tables in the database, through the migration database the CLI uses. */
async function createOutboxTables(database: IsolatedPostgres, rls = false) {
	const { withAdminConnection } = await import('../helpers/adminConnection');

	const { createOutboxMigration } = await import('../../src/core/events/outbox/migration');

	await withAdminConnection(isolatedConnection(database), database.url, (db) =>
		createOutboxMigration('test', { rls }).up(db),
	);
}

test('application captures configuration before asynchronous provisioning and discovers its modules', async () => {
	const { root, app, database } = await fixture({ frontend: 'react' });

	const runtime = (await restrictedRuntime(database)).connection.url;

	process.env.DATABASE_URL = runtime;
	process.env.MIGRATION_DATABASE_URL = database.url;

	await mkdir(join(root, 'src/modules/probe'), { recursive: true });
	await writeFile(
		join(root, 'src/modules/probe/index.ts'),
		`import { defineRoutes, get } from ${JSON.stringify(join(import.meta.dir, '../../src/bootstrap/routes'))};
export default {
	name: "probe",
	webRoutes: defineRoutes({ document: get("/document", () => new Response("document")) }),
	routes: defineRoutes({ probe: get("/probe", () => new Response("probe")) }),
};`,
	);
	await mkdir(join(root, 'src/db/migrations'), { recursive: true });
	await writeFile(
		join(root, 'src/db/migrations/0001_environment.ts'),
		`export default {
	name: '0001_environment',
	async up() {
		process.env.FRONTEND_MODE = 'api';
		process.env.DATABASE_URL = 'wrong';
	},
	async down() {},
};`,
	);

	const boot = await app.boot({
		migrate: true,
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	expect(process.env.DATABASE_URL).toBe('wrong');
	expect(boot.config.databaseUrl).toBe(runtime);
	// The native HTTP transport owns /assets independently of application routes.
	expect(Object.keys(boot.routes).sort()).toEqual([
		'/_strata/pages/:file',
		'/api/v1/probe',
		'/document',
		'/health',
		'/live',
		'/ready',
	]);
	expect(Object.keys(boot.queue)).toEqual(['dispatch']);
	expect(boot.queueCapabilities.dispatcher).toBe(boot.queue);
	expect(boot.queueCapabilities.driver).toBe('sync');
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
	['allows application-owned invalidation', { cache: { invalidateOnModelWrite: false } }, 'cached'],
] as const)('composeApplication %s', async (_label, choices, expected) => {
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

	const { app, database } = await fixture({
		register: { models: [Note] },
		...choices,
	});

	await connect(database).unsafe('CREATE TABLE note (id SERIAL PRIMARY KEY, body TEXT NOT NULL)');
	const boot = await app.boot({
		services: listener.services,
		persistence: { modelEffects: listener.modelEffects },
		onConstructed(owner) {
			owners.push(owner);
		},
	});

	const cache = boot.context.dependencies.cache.tags('note');

	expect(await cache.remember('recent', async () => 'cached', 60_000)).toBe('cached');
	await boot.invoke(
		{ kind: 'command', actor: { kind: 'system', policy: 'test.cache-invalidation' } },
		({ database }) =>
			database.transaction((selected) => selected.model(Note).create({ body: 'test' })),
	);
	expect(explicitEffects).toBe(1);
	expect(await cache.remember('recent', async () => 'fresh', 60_000)).toBe(expected);
});

// The shape of fixture migration 0008.
const failedJobSchema =
	'CREATE TABLE failed_job(id BIGSERIAL PRIMARY KEY,job_name VARCHAR(255) NOT NULL,job_id TEXT NOT NULL,handoff TEXT,delivery_key TEXT UNIQUE,payload JSONB NOT NULL,exception TEXT NOT NULL,failed_at TIMESTAMPTZ NOT NULL DEFAULT NOW())';

test.each([false, true])(
	'composeApplication inline retry preserves original recovery state (fails: %s)',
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

		class DispatchController {
			constructor(private readonly services: ModuleServices) {}

			async dispatch(): Promise<Response> {
				await this.services.queue.dispatch(new RetryJob(), {});

				return new Response('accepted');
			}
		}

		const { app, database } = await fixture({
			register: { jobs: [RetryJob] },
			routes: { api: defineRoutes({ retry: get('/dispatch', [DispatchController, 'dispatch']) }) },
		});

		const native = connect(database);

		await native.unsafe(failedJobSchema);

		const http = await app.boot({
			mode: 'http',
			migrate: false,
			server: { port: 0, hostname: '127.0.0.1' },
			onConstructed(owner) {
				owners.push(owner);
			},
		});

		expect(Object.keys(http.queue)).toEqual(['dispatch']);
		expect(http.queueCapabilities.driver).toBe('sync');
		ok(http.server);
		const response = await fetch(new URL('/api/v1/dispatch', http.server.url));

		expect(response.status).toBe(200);
		expect(await response.text()).toBe('accepted');
		expect(received).toHaveLength(1);
		const httpFailures = await native.unsafe('SELECT exception FROM failed_job');

		expect(httpFailures).toEqual(
			fails ? [{ exception: expect.stringContaining('retried handler failed') }] : [],
		);
		await native.unsafe('DELETE FROM failed_job');
		received.length = 0;

		const boot = await app.boot({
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

		expect(Object.keys(boot.context.container.resolve(QUEUE_TOKEN))).toEqual(['dispatch']);
		await queueRetryCommand(String(failed.id), () => boot, undefined);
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
	'composeApplication queue retry uses the effective %s queue',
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
			register: { jobs: [RetryJob] },
		});

		const native = connect(database);

		await native.unsafe(failedJobSchema);

		const boot = await app.boot({
			migrate: false,
			mode: 'command',
			environment: testDatabaseEnvironment(database),
			testing: {
				services: [
					valueService(QUEUE_TOKEN, replacement),
					...(replacementKind === 'replay'
						? [valueService(CORE_FAILED_JOB_REPLAYER_TOKEN, { retryFailedJob: replay })]
						: []),
				],
			},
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

		const retry = queueRetryCommand(
			String(failed.id),
			() => ({ ...boot, queueServices }),
			undefined,
		);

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

test('invalid deployment choices fail before the database is read', async () => {
	const { app } = await fixture();

	process.env.DATABASE_URL = UNOPENED_POSTGRES.url;

	process.env.FRONTEND_MODE = 'react';
	await expect(app.boot()).rejects.toThrow(
		new TypeError('FRONTEND_MODE="react" does not match the application\'s frontend "api".'),
	);
	// A value that is not a short name is never repeated.
	process.env.FRONTEND_MODE = 'postgres://admin:hunter2@db/app';
	await expect(app.boot()).rejects.toThrow(
		new TypeError('FRONTEND_MODE does not match the application\'s frontend "api".'),
	);
});

test('explicit boot environments isolate concurrent apps and discard later input changes', async () => {
	// Provisioned first: the fixture clears the database variables the administrator connection reads.
	const owned = {
		first: await provision('b5_boot_first'),
		second: await provision('b5_boot_second'),
	};

	const { app } = await fixture({
		routes: {
			api: defineRoutes({
				owner: get('/owner', async ({ database }) => {
					const rows = await database.execute<{ name: string }>({
						text: 'SELECT name FROM boot_owner',
						params: [],
					});

					return Response.json(rows[0]);
				}),
			}),
		},
	});

	process.env.APP_ENV = 'production';
	process.env.APP_DATABASE_URL = unopenedUrl('ambient');
	process.env.MIGRATION_DATABASE_URL = unopenedUrl('ambient_migration');
	process.env.AUTH_DEV_HEADERS = 'true';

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
		app.boot({
			mode: 'http',
			environment,
			migrate: false,
			server: { port: 0, hostname: '127.0.0.1' },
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
	expect(a.context.container.resolve(APPLICATION_SETTINGS).redisUrl).toBe(firstRedis);
	expect(b.context.container.resolve(APPLICATION_SETTINGS).redisUrl).toBe(secondRedis);

	for (const boot of [a, b]) {
		const environment = boot.context.container.resolve(ENVIRONMENT_TOKEN);

		expect(Object.isFrozen(environment)).toBe(true);
		expect(environment.APP_DATABASE_URL).toBeUndefined();
		expect(environment.MIGRATION_DATABASE_URL).toBeUndefined();
		expect(environment.AUTH_DEV_HEADERS).toBeUndefined();
	}

	expect(await (await fetch(new URL('/api/v1/owner', a.server.url))).json()).toEqual({
		name: 'first',
	});
	expect(await (await fetch(new URL('/api/v1/owner', b.server.url))).json()).toEqual({
		name: 'second',
	});
});

test('every invalid variable is reported together before secrets or migrations', async () => {
	const {
		app: { boot: bootComposed },
	} = await fixture();

	const failure = await bootComposed({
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
		'AUTH_DEV_HEADERS',
		'QUEUE_DRIVER',
		'RATE_LIMIT_PER_MINUTE',
	]);
	expect(owners).toEqual([]);
});

test('Redis entries are independent of the array store capacity', async () => {
	const {
		app: { boot: bootComposed },
	} = await fixture();

	const boot = await bootComposed({
		environment: {
			...process.env,
			CACHE_DRIVER: 'redis',
			REDIS_URL: 'redis://127.0.0.1:1',
			CACHE_MAX_ENTRIES: '10001',
		},
		migrate: false,
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	expect(boot.context.application.state.phase).toBe('ready');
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
] as const)('%s fails before migrations', async (_case, settings, expected) => {
	const {
		app: { boot: bootComposed },
	} = await fixture();

	const failure = await bootComposed({
		environment: { ...process.env, DATABASE_URL: UNOPENED_POSTGRES.url, ...settings },
		migrate: true,
		onConstructed: (owner) => {
			owners.push(owner);
		},
	}).catch((error: unknown) => error);

	expect(failure).toEqual(expected);
	expect(owners).toEqual([]);
});

test('a staging boot names every missing setting and reads only the URLs it is given', async () => {
	const { app, root, definition, database } = await fixture();

	const runtime = await restrictedRuntime(database);

	const environment = {
		...PRODUCTION_BASELINE,
		APP_ENV: 'staging',
		APP_URL: 'https://staging.example.test',
		AUTH_DEV_HEADERS: 'false',
		WORKSPACE_DEV_HEADERS: 'false',
		SESSION_SECRET: 'staging-fixture-session-secret-of-sufficient-length',
	};

	process.env.APP_DATABASE_URL = unopenedUrl('ambient');
	const onConstructed: BootstrapOptions['onConstructed'] = (owner) => {
		owners.push(owner);
	};

	// One error names every problem: the missing database URL and the missing keyring.
	const sealing = composeApplication(
		{
			...definition,
			auth: defineAuth({ model: User, guards: ['api'], mfa: false, encryptEmail: true }),
		},
		{ root },
	);

	await expect(sealing.boot({ environment, onConstructed })).rejects.toThrow(
		[
			'Production startup blocked by 2 problems; fix them all before restarting:',
			'  - Missing required settings: DATABASE_URL. Set them in .env (see .env.example) or the environment.',
			'  - Set KMS_ENCRYPTION_KEYRING when encryptEmail, outbound webhooks, or MFA is enabled.',
		].join('\n'),
	);
	await expect(app.boot({ environment, onConstructed })).rejects.toThrow(
		'Missing required settings: DATABASE_URL.',
	);
	const boot = await app.boot({
		environment: {
			...environment,
			APP_DATABASE_URL: runtime.connection.url,
			MIGRATION_DATABASE_URL: unopenedUrl('explicit_migration'),
		},
		onConstructed,
	});

	expect(boot.config.databaseUrl).toBe(runtime.connection.url);
	expect(boot.context.container.resolve(ENVIRONMENT_TOKEN).DATABASE_URL).toBeUndefined();
});

test('the application entrypoint gives post-commit observers its configured budget', async () => {
	const { app } = await fixture();

	const previous = process.env.POST_COMMIT_TIMEOUT_MS;

	// The boot environment carries the budget; a different process value must not be read.
	process.env.POST_COMMIT_TIMEOUT_MS = '2222';
	try {
		const boot = await app.boot({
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

test('every provider has booted before a controller is constructed', async () => {
	let ready = false;

	let constructed = false;

	class ReadyController {
		constructor() {
			expect(ready).toBe(true);
			constructed = true;
		}

		show() {
			return null;
		}
	}

	const { app } = await fixture({
		routes: { api: defineRoutes({ ready: get('/ready', [ReadyController, 'show']) }) },
	});

	const boot = await app.boot({
		mode: 'http',
		server: { port: 0, hostname: '127.0.0.1' },
		providers: [
			{
				setup() {},
				name: 'test.ready',
				boot() {
					ready = true;
				},
			},
		],
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	expect(constructed).toBe(true);
	await boot.application.stop({ reason: 'TEST_DONE' });
});

test('each boot renders pages and errors of the application with its own settings', async () => {
	const root = await pageRoot({
		'layout.tsx':
			'export default function Layout({ appName, children }: any) { return <html><body>{appName}{children}</body></html>; }\n',
		'pages/home.tsx': 'export default function Home() { return <main>Welcome</main>; }\n',
		'pages/errors/not-found.tsx':
			'export default function NotFound({ message }: { message: string }) { return <main>{message}</main>; }\n',
	});

	const { default: Home }: { default: () => void } = await import(
		join(root, 'resources/js/pages/home.tsx')
	);

	const { app } = await fixture(
		{
			frontend: 'react',
			routes: { web: defineRoutes({ home: get('/home', () => view(Home, {})) }) },
		},
		root,
	);

	const start = (name: string) =>
		app.boot({
			mode: 'http',
			migrate: false,
			environment: {
				DATABASE_URL: process.env.DATABASE_URL,
				APP_ENV: 'test',
				APP_NAME: name,
				CACHE_DRIVER: 'array',
				QUEUE_DRIVER: 'sync',
				SESSION_SECRET: 'test-view-provider-secret-of-sufficient-length',
			},
			server: { port: 0, hostname: '127.0.0.1' },
			onConstructed(owner) {
				owners.push(owner);
			},
		});

	const [first, second] = await Promise.all([start('First'), start('Second')]);

	for (const [boot, name] of [
		[first, 'First'],
		[second, 'Second'],
	] as const) {
		ok(boot.server);

		const page = await fetch(new URL('/home', boot.server.url));

		expect(page.status).toBe(200);
		expect(page.headers.get('content-type')).toContain('text/html');
		expect(await page.text()).toContain(
			`<body>${name}<div id="strata-page"><main>Welcome</main></div>`,
		);

		const missing = await fetch(new URL('/missing', boot.server.url));

		expect(missing.status).toBe(404);
		expect(missing.headers.get('content-type')).toContain('text/html');
		expect(missing.headers.get('cache-control')).toBe('no-store');
		expect(await missing.text()).toContain(
			`<body>${name}<div id="strata-page"><main>The page you requested was not found.</main></div>`,
		);

		// A browser with cookies gets the same page inside its identity scope.
		const visited = await fetch(new URL('/missing', boot.server.url), {
			headers: { accept: 'text/html', cookie: 'theme=dark' },
		});

		expect(visited.status).toBe(404);
		expect(await visited.text()).toContain(
			`<body>${name}<div id="strata-page"><main>The page you requested was not found.</main></div>`,
		);
	}
});

test('declared services are opened per boot from its environment, before its controllers', async () => {
	const label = createServiceToken<string>('fixture.boot-label');

	const configured: string[] = [];

	const closed: string[] = [];

	class OwnerController {
		private readonly owner: string;

		constructor(services: ModuleServices) {
			this.owner = services.resolve(label);
		}

		show() {
			return { owner: this.owner };
		}
	}

	const { app } = await fixture({
		routes: { api: defineRoutes({ owner: get('/context-owner', [OwnerController, 'show']) }) },
		register: {
			providers: [
				resourceService(label, {
					dependencies: [ENVIRONMENT_TOKEN, OUTBOX_TOKEN],
					create: (environment, outbox) => {
						expect(Object.isFrozen(environment)).toBe(true);
						expect(typeof outbox.publish).toBe('function');

						const name = String(environment.FIXTURE_OWNER);

						return {
							name: 'fixture.owner',
							async open() {
								await Promise.resolve();
								configured.push(name);

								return { ok: true, value: `ready:${name}` };
							},
							close: () => {
								closed.push(name);
							},
						};
					},
				}),
			],
		},
	});

	const start = (owner: string) =>
		app.boot({
			mode: 'http',
			migrate: false,
			environment: {
				DATABASE_URL: process.env.DATABASE_URL,
				APP_ENV: 'test',
				CACHE_DRIVER: 'array',
				QUEUE_DRIVER: 'sync',
				FIXTURE_OWNER: owner,
			},
			server: { port: 0, hostname: '127.0.0.1' },
			onConstructed(application) {
				owners.push(application);
			},
		});

	const [first, second] = await Promise.all([start('first'), start('second')]);

	ok(first.server);
	ok(second.server);
	expect(configured.toSorted()).toEqual(['first', 'second']);
	expect(await (await fetch(new URL('/api/v1/context-owner', first.server.url))).json()).toEqual({
		owner: 'ready:first',
	});
	await first.context.dispose();
	expect(closed).toEqual(['first']);
	expect(await (await fetch(new URL('/api/v1/context-owner', second.server.url))).json()).toEqual({
		owner: 'ready:second',
	});
	await second.context.dispose();
	expect(closed).toEqual(['first', 'second']);
});

test('a declared service that fails to start is cleaned up before route assembly or transport admission', async () => {
	const events: string[] = [];

	const opened = createServiceToken<string>('fixture.opened');

	class UnreachedController {
		constructor() {
			events.push('routes');
		}

		show() {
			return null;
		}
	}

	const { app } = await fixture({
		routes: { api: defineRoutes({ unreached: get('/unreached', [UnreachedController, 'show']) }) },
		register: {
			providers: [
				resourceService(opened, {
					create: () => ({
						name: 'fixture.opened',
						open: () => ({ ok: true, value: 'opened' }),
						close: () => {
							events.push('cleanup');
						},
					}),
				}),
				service(createServiceToken<string>('fixture.failure'), {
					dependencies: [opened],
					create: () => {
						throw new Error('Declared service failed.');
					},
				}),
			],
		},
	});

	await expect(
		app.boot({
			mode: 'http',
			migrate: false,
			server: { port: 0, hostname: '127.0.0.1' },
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
	).rejects.toThrow('Declared service failed.');
	expect(events).toEqual(['cleanup']);
});

test('a consuming service shares the instance routes read and closes before it', async () => {
	const token = createServiceToken<Readonly<{ label: string }>>('fixture.canonical');

	const exposed = createServiceToken<Readonly<{ label: string }>>('fixture.exposed');

	const opened: string[] = [];

	const closed: string[] = [];

	const consumed = new Set<Readonly<{ label: string }>>();

	class ResourceController {
		private readonly resource: Readonly<{ label: string }>;

		constructor(services: ModuleServices) {
			this.resource = services.resolve(exposed);
			expect(consumed.has(this.resource)).toBe(true);
		}

		show() {
			return this.resource;
		}
	}

	const { app } = await fixture({
		routes: {
			api: defineRoutes({ resource: get('/context-service', [ResourceController, 'show']) }),
		},
		register: {
			providers: [
				resourceService(token, {
					dependencies: [ENVIRONMENT_TOKEN],
					create: (environment) => ({
						name: 'fixture.resource',
						open() {
							const label = String(environment.FIXTURE_OWNER);

							opened.push(label);

							return { ok: true, value: Object.freeze({ label }) };
						},
						close(instance) {
							closed.push(instance.label);
						},
					}),
				}),
				aliasService(exposed, token),
				resourceService(createServiceToken<boolean>('fixture.consumer'), {
					dependencies: [exposed, ENVIRONMENT_TOKEN],
					create: (resource, environment) => ({
						name: 'fixture.consumer',
						open() {
							expect(resource.label).toBe(String(environment.FIXTURE_OWNER));
							consumed.add(resource);

							return { ok: true, value: true };
						},
						close: () => {
							expect(closed).not.toContain(resource.label);
						},
					}),
				}),
			],
		},
	});

	const start = async (label: string) => {
		const boot = await app.boot({
			mode: 'http',
			migrate: false,
			environment: {
				DATABASE_URL: process.env.DATABASE_URL,
				APP_ENV: 'test',
				CACHE_DRIVER: 'array',
				QUEUE_DRIVER: 'sync',
				FIXTURE_OWNER: label,
			},
			onConstructed(application) {
				owners.push(application);
			},
			server: { port: 0, hostname: '127.0.0.1' },
		});

		ok(boot.server);
		expect(await (await fetch(new URL('/api/v1/context-service', boot.server.url))).json()).toEqual(
			{
				label,
			},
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

test('a boot takes only application-lifetime service declarations', async () => {
	const { definition, root } = await fixture();

	const token = createServiceToken<string>('fixture.execution');

	const boot = (providers: readonly ServiceDeclaration[]) =>
		composeApplication(
			{
				...definition,
				register: { providers },
			},
			{ root },
		).boot();

	await expect(
		boot([service(token, { lifetime: 'execution', create: () => 'execution' })]),
	).rejects.toThrow('application service "fixture.execution" must have application lifetime.');
	await expect(boot([{ kind: 'value', token, value: 'forged' } as never])).rejects.toThrow(
		'application providers are made by',
	);
});

test('native HTTP owns health/metrics, public routes and cleanup independently of ambient env', async () => {
	let healthy = true;

	using collector = Bun.serve({ port: 0, fetch: () => new Response() });

	const { root, app } = await fixture({
		metrics: { failedJobs: {}, outbox: {} },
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
		`import {Policy} from ${JSON.stringify(join(process.cwd(), 'src/core/auth/policy.ts'))};
class ProbePolicy extends Policy {}
export default {name:"probe",policies:[ProbePolicy],providers:[]};`,
	);
	process.env.OTEL_EXPORTER_OTLP_ENDPOINT = String(collector.url);
	const boot = await app.boot({
		mode: 'http',
		server: { port: 0, hostname: '127.0.0.1' },
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	expect(boot.context.container.resolve(OUTBOX_TOKEN)).toBe(boot.outbox);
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
	const metrics = await fetch(new URL('/metrics', url));

	expect(metrics.status).toBe(200);
	// The collectors the definition names are scraped, whether or not their tables exist.
	const scraped = await metrics.text();

	expect(scraped).toContain('strata_queue_failed_job_collector_success');
	expect(scraped).toContain('strata_outbox_collector_success');
	// The pool and the application's tracing need no entry in the definition.
	expect(scraped).toContain('strata_database_pool_collector_success 1');
	expect(scraped).toContain('strata_tracing_active 1');
	expect((await boot.application.stop({ reason: 'TEST_DONE' })).successful).toBe(true);
	await expect(fetch(new URL('/health', url))).rejects.toBeDefined();
});

test.each([undefined, true] as const)(
	'an unready schema names its reason to an operator, workspaces %s',
	async (workspaces) => {
		let healthy = true;

		const { app, database, root } = await fixture({
			workspaces,
			health: async () => healthy,
		});

		const admin = connect(database);

		if (workspaces) {
			await admin.unsafe(
				"CREATE TABLE workspaces (id integer, slug text, status text NOT NULL DEFAULT 'active'); GRANT SELECT ON workspaces TO PUBLIC",
			);
		}

		// A run of the schema check is shared for an interval, so each condition gets its own boot.
		const probesFor = async () => {
			const boot = await app.boot({
				environment: {
					...process.env,
					RLS_UNISOLATED_TABLES: 'workspaces,framework_migrations',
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
			reason: 'The health check of defineApplication returned false.',
		});
		healthy = true;

		if (workspaces) {
			// A boot refuses an unisolated table, so it appears after this one.
			const probes = await probesFor();

			await admin.unsafe('CREATE TABLE loose (id integer)');
			expect((await probes.schemaReport()).reason).toStartWith(
				'Workspace isolation is incomplete: loose ',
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
			'CREATE TABLE framework_migrations (name text, application_order bigint); GRANT SELECT ON framework_migrations TO PUBLIC',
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
	const boot = await app.boot({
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
				database.transaction((tx) =>
					boot.outbox.publish(tx, 'undeclared', {}, { workspaceId: null }),
				),
		),
	).rejects.toThrow();
	expect((await boot.application.stop({ reason: 'TEST_DONE' })).successful).toBe(true);
	await polling;
});

/** Accounts a directory may provision, which nothing else reaches. */
const DIRECTORY_AUTH = { guards: ['api'], mfa: false, scim: true } as const;

/** What a boot with `DIRECTORY_AUTH` and one workspace takes; `tokens` are its directories'. */
const directoryBoot = (tokens = '1:fixture-directory-token') =>
	({
		environment: {
			DATABASE_URL: process.env.DATABASE_URL,
			APP_ENV: 'development',
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
			SCIM_WORKSPACE_TOKENS: tokens,
			SIGNED_URL_SECRET: process.env.SIGNED_URL_SECRET,
		},
		migrate: false,
		onConstructed: (owner) => {
			owners.push(owner);
		},
	}) satisfies BootstrapOptions;

const SERVING = { mode: 'http', server: { port: 0, hostname: '127.0.0.1' } } as const;

/** The directory of workspace 1 creates an account. */
const provisionAccount = (url: URL) =>
	fetch(url, {
		method: 'POST',
		headers: {
			authorization: 'Bearer fixture-directory-token',
			'content-type': 'application/scim+json',
		},
		body: JSON.stringify({
			schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
			userName: 'provisioned@example.test',
		}),
	});

test('SCIM in an app without workspaces serves the directory of workspace 1 alone', async () => {
	const { app, database } = await fixture({ auth: defineAuth({ ...DIRECTORY_AUTH, model: User }) });

	const sql = connect(database);

	await createAccountTables(sql);

	await expect(
		app.boot({ ...directoryBoot('1:fixture-directory-token,8:other-directory-token'), ...SERVING }),
	).rejects.toThrow('SCIM_WORKSPACE_TOKENS names workspace 8');

	const boot = await app.boot({ ...directoryBoot(), ...SERVING });

	const url = new URL('/scim/v2/Users', defined(boot.server).url);

	const response = await fetch(url, {
		headers: { authorization: 'Bearer fixture-directory-token' },
	});

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ totalResults: 0, Resources: [] });
	expect((await provisionAccount(url)).status).toBe(201);
	expect(
		await sql.unsafe(
			'SELECT u.email_lookup, p.workspace_id FROM users u JOIN auth_scim_profiles p ON p.user_id = u.id',
		),
	).toEqual([{ email_lookup: 'provisioned@example.test', workspace_id: 1 }]);

	// The profile goes with its account.
	await sql.unsafe('DELETE FROM users');
	expect(await sql.unsafe('SELECT id FROM auth_scim_profiles')).toEqual([]);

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

test('without workspaces the events of a directory and of a workspace command are delivered', async () => {
	const delivered: unknown[] = [];

	const { app, database } = await fixture({
		auth: defineAuth({ ...DIRECTORY_AUTH, model: User }),
		register: {
			listeners: [
				defineObserver(User, {
					created: (_user, { outbox }) =>
						DB.transaction((tx) => outbox.publish(tx, 'account.created', 'a directory')),
				}),
				defineDurableListener({
					name: 'account.welcome',
					event: 'account.created',
					handle: ({ payload }) => {
						delivered.push([payload, currentWorkspace()]);
					},
				}),
			],
		},
	});

	await createOutboxTables(database);
	await createAccountTables(connect(database));

	const boot = await app.boot({ ...directoryBoot(), ...SERVING });

	const created = await provisionAccount(new URL('/scim/v2/Users', defined(boot.server).url));

	expect(created.status).toBe(201);

	const command = await app.boot(directoryBoot());

	let entered = false;

	await expect(
		command.commandScope.withWorkspace('7', () => {
			entered = true;
		}),
	).rejects.toThrow(
		'withWorkspace names workspace 7, but without workspaces only workspace 1 exists.',
	);
	expect(entered).toBe(false);
	await command.commandScope.withWorkspace('1', (db) =>
		command.outbox.publish(db, 'account.created', 'a command of workspace 1'),
	);

	const { outboxWorker } = await app.boot({ ...directoryBoot(), mode: 'outbox-worker' });

	const polling = outboxWorker.start();

	const deadline = Date.now() + 5000;

	while (delivered.length < 2 && Date.now() < deadline) {
		await Bun.sleep(10);
	}

	await outboxWorker.stop();
	await polling;
	expect(delivered).toEqual([
		['a directory', { id: 1, slug: 'default' }],
		['a command of workspace 1', { id: 1, slug: 'default' }],
	]);
	expect(
		await connect(
			database,
		)`SELECT status, error_code FROM strata_outbox_delivery WHERE status <> 'completed'`,
	).toEqual([]);
});

test('starter shares selected workspace metadata between SCIM and durable delivery', async () => {
	const delivered: (WorkspaceContext | null)[] = [];

	const resolved: number[] = [];

	const expected = { id: 7, slug: 'fixture', metadata: { locale: 'fr' } };

	const { app, database } = await fixture({
		auth: defineAuth({ ...DIRECTORY_AUTH, model: User }),
		register: {
			listeners: [
				{
					name: 'fixture.deliver',
					event: 'fixture.created',
					async handle() {
						delivered.push(currentWorkspace());
					},
				},
			],
		},
		workspaces: {
			async resolve(database, id) {
				resolved.push(id);
				const [row] = await database.execute<{ id: number; slug: string; locale: string }>({
					text: 'SELECT id, slug, locale FROM workspaces WHERE id = $1',
					params: [id],
				});

				return row ? { id: row.id, slug: row.slug, metadata: { locale: row.locale } } : null;
			},
		},
	});

	await createOutboxTables(database, true);
	await createAccountSchema(app, migrationEnvironment(database), { rls: true });
	const seed = connect(database);

	await seed.unsafe('ALTER TABLE workspaces ADD locale TEXT');
	await seed.unsafe("INSERT INTO workspaces (id, slug, locale) VALUES (7, 'fixture', 'fr')");
	const { role } = await rlsConfiguration(database);

	await seed.unsafe(`REVOKE ALL ON workspaces FROM ${role}`);

	const environment = {
		DATABASE_URL: process.env.DATABASE_URL,
		OPERATIONS_DATABASE_URL: process.env.OPERATIONS_DATABASE_URL,
		APP_ENV: 'development',
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		SCIM_WORKSPACE_TOKENS: '7:fixture-directory-token,8:missing-workspace-token',
		SIGNED_URL_SECRET: process.env.SIGNED_URL_SECRET,
	};

	const onConstructed: NonNullable<BootstrapOptions['onConstructed']> = (owner) => {
		owners.push(owner);
	};

	const boot = await app.boot({
		mode: 'http',
		environment,
		migrate: false,
		server: { port: 0, hostname: '127.0.0.1' },
		onConstructed,
	});

	ok(boot.server);
	const url = new URL('/scim/v2/Users', boot.server.url);

	const response = await fetch(url, {
		headers: { authorization: 'Bearer fixture-directory-token' },
	});

	expect(response.status).toBe(200);
	expect(resolved).toEqual([7]);
	expect((await fetch(url)).status).toBe(401);
	expect(
		(await fetch(url, { headers: { authorization: 'Bearer missing-workspace-token' } })).status,
	).toBe(401);
	expect(resolved).toEqual([7, 8]);
	await boot.invoke(
		{
			kind: 'command',
			actor: { kind: 'system', policy: 'fixture' },
			workspace: { id: expected.id },
		},
		({ database, policy }) =>
			policy.run(database, { kind: 'workspace', workspaceId: expected.id }, (tx) =>
				boot.outbox.publish(tx, 'fixture.created', {}, { workspaceId: expected.id }),
			),
	);
	const worker = await app.boot({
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

test('a durable listener publishes the next event of a chain in its own transaction, once for its id', async () => {
	const finished = Promise.withResolvers<string>();

	let attempts = 0;

	const reserve = defineDurableListener({
		name: 'fixture.reserve',
		event: 'fixture.ordered',
		async handle(event, _context, { outbox }) {
			await DB.transaction(async (tx) => {
				await tx.execute({ text: 'INSERT INTO steps VALUES ($1)', params: [event.id] });

				// The same id twice is one event, as when a listener runs again after its commit.
				for (let copy = 0; copy < 2; copy++) {
					await outbox.publish(tx, 'fixture.reserved', event.payload, { id: `next.${event.id}` });
				}

				if (++attempts === 1) {
					throw new Error('The first attempt rolls back.');
				}
			});
		},
	});

	const ship = defineDurableListener({
		name: 'fixture.ship',
		event: 'fixture.reserved',
		handle: ({ id }) => finished.resolve(id),
	});

	const { app, database } = await fixture({
		outbox: { retryDelayMs: 1 },
		register: { listeners: [reserve, ship] },
	});

	await createOutboxTables(database);
	const sql = connect(database);

	await sql.unsafe('CREATE TABLE steps (event_id text)');
	const onConstructed: NonNullable<BootstrapOptions['onConstructed']> = (owner) => {
		owners.push(owner);
	};

	const worker = await app.boot({ mode: 'outbox-worker', migrate: false, onConstructed });

	const id = await worker.invoke(
		{ kind: 'command', actor: { kind: 'system', policy: 'fixture' } },
		({ database }) =>
			database.transaction((tx) => worker.outbox.publish(tx, 'fixture.ordered', { order: 1 })),
	);

	const polling = worker.outboxWorker.start();

	try {
		expect(await bounded(finished.promise, 'chained event')).toBe(`next.${id}`);
	} finally {
		await worker.outboxWorker.stop();
		await polling;
	}

	expect(attempts).toBe(2);
	expect([...(await sql.unsafe('SELECT event_id FROM steps'))]).toEqual([{ event_id: id }]);
	expect([
		...(await sql.unsafe(
			'SELECT listener_name, attempts, status FROM strata_outbox_delivery ORDER BY listener_name',
		)),
	]).toEqual([
		{ listener_name: 'fixture.reserve', attempts: 2, status: 'completed' },
		{ listener_name: 'fixture.ship', attempts: 1, status: 'completed' },
	]);
});

test('starter command outbox operations reuse the publishing owner and stay out of HTTP and workers', async () => {
	const listener = 'fixture.effect';

	const { app, database } = await fixture({
		register: { listeners: [{ name: listener, event: 'fixture.created', async handle() {} }] },
	});

	await createOutboxTables(database);
	const onConstructed: NonNullable<BootstrapOptions['onConstructed']> = (owner) => {
		owners.push(owner);
	};

	const command = await app.boot({ onConstructed });

	const operations = command.outboxOperations;

	expect(Object.keys(operations).sort()).toEqual([
		'forget',
		'getDelivery',
		'listFailed',
		'listUnregistered',
		'retry',
	]);
	expect(Object.isFrozen(operations)).toBe(true);
	expect(command.context.container.resolve(OUTBOX_TOKEN)).toBe(command.outbox);
	expect(Object.keys(command.outbox)).toEqual(['publish']);
	const envelope = { kind: 'command', actor: { kind: 'system', policy: 'fixture' } } as const;

	const id = await command.invoke(envelope, ({ database }) =>
		database.transaction((tx) =>
			command.outbox.publish(tx, 'fixture.created', {}, { workspaceId: null }),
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
	await operations.retry(id, listener);
	expect(await read()).toMatchObject({ status: 'pending', attempts: 0 });
	const http = await app.boot({
		mode: 'http',
		migrate: false,
		server: { port: 0, hostname: '127.0.0.1' },
		onConstructed,
	});

	const worker = await app.boot({ mode: 'outbox-worker', migrate: false, onConstructed });

	for (const other of [http, worker]) {
		expect(other.outboxOperations).toBeUndefined();
		expect(other.context.container.resolve(OUTBOX_TOKEN)).toBe(other.outbox);
		expect(Object.keys(other.outbox)).toEqual(['publish']);
	}

	await expect(
		http.invoke(envelope, ({ database }) => operations.getDelivery(database, id, listener)),
	).rejects.toThrow();
});

test('invalid config and a missing worker transport reject before the database is read', async () => {
	const { app } = await fixture();

	process.env.DATABASE_URL = UNOPENED_POSTGRES.url;
	process.env.PORT = '123garbage';
	process.env.DATABASE_URL = UNOPENED_POSTGRES.url;
	await expect(app.boot({ migrate: true })).rejects.toThrow('PORT');
	process.env.PORT = '3000';
	await expect(app.boot({ mode: 'worker', migrate: true })).rejects.toThrow('REDIS_URL');
});

test('a Redis older than the supported minimum refuses every boot mode before migrations', async () => {
	const { app } = await fixture();

	process.env.DATABASE_URL = UNOPENED_POSTGRES.url;
	const redis = startFakeRedisServer('8.11.3');

	try {
		for (const mode of ['http', 'command', 'worker'] as const) {
			await expect(
				app.boot({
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
});

/** Belongs to workspace 8. */
const ACCOUNT = { email: 'member@example.test', password: 'Seeded!Password1' };

const WORKSPACES = [1, 7, 8].map((id) => ({ workspace: { id, slug: `workspace-${id}` } }));

async function startPublicWorkspaceServer(
	publicHost?: ApplicationWorkspaces['publicHost'],
	appUrl = 'https://app.example.test',
) {
	const { app, database } = await fixture({
		workspaces: { publicHost },
		auth: defineAuth({ model: User, guards: ['api'], mfa: false }),
		routes: WORKSPACE_ROUTE,
	});

	await createAccountSchema(app, migrationEnvironment(database), { rls: true });
	await connect(database).unsafe(
		"INSERT INTO workspaces (id, slug) VALUES (1, 'workspace-1'), (7, 'workspace-7'), (8, 'workspace-8')",
	);
	const seeding = await app.boot({ migrate: false });

	await seeding.seed(({ accounts }) => accounts.create({ ...ACCOUNT, verified: true }), {
		workspaceId: 8,
	});
	await seeding.application.stop();

	Object.assign(process.env, {
		...PRODUCTION_BASELINE,
		APP_ENV: 'production',
		AUTH_BASIC_ENABLED: 'true',
		APP_URL: appUrl,
		POSTGRES_PASSWORD: crypto.randomUUID(),
		STRATA_APP_PASSWORD: crypto.randomUUID(),
		APP_DEBUG: 'false',
		AUTH_DEV_HEADERS: 'false',
		WORKSPACE_DEV_HEADERS: 'false',
	});
	delete process.env.CSRF_TARGET_ORIGIN;

	const { server, context } = await app.boot({
		mode: 'http',
		server: { port: 0, hostname: '127.0.0.1' },
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	ok(server, 'Expected a native HTTP listener');

	const request = (host: string, headers?: Record<string, string>, signal?: AbortSignal) =>
		fetch(new URL('/api/v1/workspace', server.url), { headers: { host, ...headers }, signal });

	return { request, selection: context.container.resolve(CORE_WORKSPACE_SELECTION_TOKEN) };
}

test('starter guest metadata resolves the workspace directory through operations', async () => {
	const workspace = { id: 7, slug: 'catalog' };

	const domains = new Map([
		['catalog.example.test', workspace.id],
		['missing.example.test', 8],
	]);

	const { app, database } = await fixture({
		auth: defineAuth({ model: User, guards: ['api'], mfa: false }),
		workspaces: { publicHost: async (host) => domains.get(host) ?? null },
		routes: WORKSPACE_ROUTE,
	});

	const { role } = await rlsConfiguration(database);

	await connect(database).unsafe(`
		CREATE TABLE workspaces (id INTEGER PRIMARY KEY, slug TEXT, status TEXT NOT NULL DEFAULT 'active');
		INSERT INTO workspaces VALUES (7, 'catalog');
		REVOKE ALL ON workspaces FROM ${role};
	`);

	const boot = await app.boot({
		mode: 'http',
		migrate: false,
		server: { port: 0, hostname: '127.0.0.1' },
		onConstructed(owner) {
			owners.push(owner);
		},
	});

	const url = new URL('/api/v1/workspace', defined(boot.server).url);

	const response = await fetch(url, { headers: { host: 'catalog.example.test' } });

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ workspace });
	expect((await fetch(url, { headers: { host: 'missing.example.test' } })).status).toBe(403);
});

test('starter resolves app-owned domains from each boot database and proxy policy', async () => {
	// Provisioned first: the fixture clears the database variables the administrator connection reads.
	const owned = { one: await provision('b5_domains_one'), two: await provision('b5_domains_two') };

	const { app } = await fixture({
		auth: defineAuth({ model: User, guards: ['api'], mfa: false }),
		routes: WORKSPACE_ROUTE,
		workspaces: {
			async publicHost(hostname, { environment, invoke }) {
				expect(Object.isFrozen(environment)).toBe(true);

				return invoke(
					{ kind: 'request', actor: { kind: 'system', policy: 'fixture.domain-directory' } },
					async ({ database }) => {
						const [row] = await database.execute<{ workspace_id: number }>({
							text: 'SELECT workspace_id FROM approved_domains WHERE hostname = $1',
							params: [hostname],
						});

						return row?.workspace_id ?? null;
					},
				);
			},
		},
	});

	const configured = {
		one: await rlsConfiguration(owned.one),
		two: await rlsConfiguration(owned.two),
	};

	for (const [name, id] of [
		['one', 7],
		['two', 8],
	] as const) {
		const seed = connect(owned[name]);

		await seed.unsafe(
			'CREATE TABLE approved_domains (hostname TEXT PRIMARY KEY, workspace_id INTEGER)',
		);
		await seed.unsafe('INSERT INTO approved_domains VALUES ($1, $2), ($3, $4)', [
			'primary.example.test',
			id,
			'forwarded.example.test',
			9,
		]);
		await seed.unsafe(
			"CREATE TABLE workspaces (id INTEGER PRIMARY KEY, slug TEXT, status TEXT NOT NULL DEFAULT 'active')",
		);
		await seed.unsafe('INSERT INTO workspaces SELECT id, $1 || id FROM unnest(ARRAY[7, 8, 9]) id', [
			'workspace-',
		]);
		await seed.unsafe(`REVOKE ALL ON workspaces FROM ${configured[name].role}`);
	}

	const start = (name: 'one' | 'two', trustProxy: boolean) =>
		app.boot({
			mode: 'http',
			migrate: false,
			environment: {
				APP_ENV: 'development',
				CACHE_DRIVER: 'array',
				QUEUE_DRIVER: 'sync',
				RLS_UNISOLATED_TABLES: 'approved_domains',
				SIGNED_URL_SECRET: process.env.SIGNED_URL_SECRET,
				DATABASE_URL: configured[name].connection.url,
				OPERATIONS_DATABASE_URL: configured[name].operationsUrl,
				...(trustProxy ? { TRUSTED_PROXIES: '127.0.0.1', TRUST_FORWARDED_HOST: 'true' } : {}),
				WORKSPACE_DEV_HEADERS: 'false',
			},
			server: { port: 0, hostname: '127.0.0.1' },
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
		const url = new URL('/api/v1/workspace', boot.server.url);

		const selection = boot.context.container.resolve(CORE_WORKSPACE_SELECTION_TOKEN);

		expect(await selection.resolveWorkspaceId('primary.example.test')).toBe(direct);
		const response = await fetch(url, { headers: { host: 'PRIMARY.example.test.:443' } });

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			workspace: { id: direct, slug: `workspace-${direct}` },
		});
		const proxy = await fetch(url, {
			headers: { host: 'primary.example.test', 'x-forwarded-host': 'forwarded.example.test' },
		});

		expect(proxy.status).toBe(200);
		expect(await proxy.json()).toEqual({
			workspace: { id: forwarded, slug: `workspace-${forwarded}` },
		});
		expect((await fetch(url, { headers: { host: 'unknown.example.test' } })).status).toBe(403);
	}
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

		const { request } = await startPublicWorkspaceServer(async (_host, { invoke }) => {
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
		});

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

test('starter native HTTP defaults to the APP_URL host and ignores forwarding', async () => {
	const { request } = await startPublicWorkspaceServer();

	const approved = await request('app.example.test', { 'x-forwarded-host': 'other.example.test' });

	expect(approved.status).toBe(200);
	expect(await approved.json()).toEqual(WORKSPACES[0]);
	expect(
		(await request('other.example.test', { 'x-forwarded-host': 'app.example.test' })).status,
	).toBe(403);
});

test('starter normalizes the configured canonical host for both ways to select a workspace', async () => {
	const { request, selection } = await startPublicWorkspaceServer(
		undefined,
		'https://APP.example.test.:8443',
	);

	expect(await selection.resolveWorkspaceId('app.example.test')).toBe(1);
	expect(await selection.resolveWorkspaceId('other.example.test')).toBeNull();
	const canonical = await request('app.example.test');

	expect(canonical.status).toBe(200);
	expect(await canonical.json()).toEqual(WORKSPACES[0]);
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

		const { request, selection } = await startPublicWorkspaceServer(
			async (host) => domains.get(host) ?? null,
		);

		const catalog = await request('CATALOG.example.test.:443', { 'x-workspace-id': '8' });

		expect(catalog.status).toBe(200);
		expect(await catalog.json()).toEqual(WORKSPACES[1]);
		const other = await request('other.example.test');

		expect(other.status).toBe(200);
		expect(await other.json()).toEqual(WORKSPACES[2]);
		expect((await request('app.example.test')).status).toBe(403);
		expect((await request('missing.example.test')).status).toBe(403);
		const forwarded = await request('catalog.example.test', {
			'x-forwarded-host': 'other.example.test',
			'x-forwarded-for': '127.0.0.1',
		});

		expect(forwarded.status).toBe(200);
		expect(await forwarded.json()).toEqual(WORKSPACES[trusted ? 2 : 1]);
		const authorization = {
			authorization: `Basic ${btoa(`${ACCOUNT.email}:${ACCOUNT.password}`)}`,
		};

		const account = await request('other.example.test', authorization);

		expect(account.status).toBe(200);
		expect(await account.json()).toEqual(WORKSPACES[2]);
		// The host names the workspace; an account that is no member of it visits as a guest.
		const visiting = await request('catalog.example.test', authorization);

		expect(await visiting.json()).toEqual(WORKSPACES[1]);
		expect((await request('unknown.example.test', authorization)).status).toBe(403);
		expect(await selection.resolveWorkspaceId('catalog.example.test')).toBe(7);
		expect(await selection.resolveWorkspaceId('app.example.test')).toBeNull();
	});
}

test('production metrics without a scrape token advertise only the unavailable response', async () => {
	const { app, database } = await fixture({ metrics: true });

	const runtime = await restrictedRuntime(database);

	const environment = {
		...PRODUCTION_BASELINE,
		APP_ENV: 'production',
		APP_URL: 'https://app.example.test',
		DATABASE_URL: runtime.connection.url,
		AUTH_DEV_HEADERS: 'false',
		WORKSPACE_DEV_HEADERS: 'false',
		SESSION_SECRET: 'production-fixture-session-secret-of-sufficient-length',
	};

	const { inventory } = await app.inspectRoutes(environment);

	const scrape = inventory.find(({ path, method }) => path === '/metrics' && method === 'GET');

	expect(scrape?.openApi?.responses).toEqual({ 404: { description: 'Scrape unavailable' } });
	const boot = await app.boot({
		mode: 'http',
		environment,
		server: { port: 0, hostname: '127.0.0.1' },
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	const url = new URL('/metrics', defined(boot.server).url);

	expect((await fetch(url)).status).toBe(404);
});

test('production entrypoint snapshots host policy and drains HTTP on its installed signal', async () => {
	const { serveApplication } = await import('../../src/bootstrap/application/serve');

	const { HTTP_PERSISTENCE_OPTIONS } = await import('../../src/bootstrap/httpPersistence');

	const { app, database } = await fixture({ metrics: true });

	const runtime = await restrictedRuntime(database);

	Object.assign(process.env, {
		...PRODUCTION_BASELINE,
		APP_ENV: 'production',
		APP_URL: 'https://app.example.test',
		DATABASE_URL: runtime.connection.url,
		POSTGRES_PASSWORD: crypto.randomUUID(),
		STRATA_APP_PASSWORD: crypto.randomUUID(),
		APP_DEBUG: 'false',
		AUTH_DEV_HEADERS: 'false',
		WORKSPACE_DEV_HEADERS: 'false',
		// CI enables SCIM for the shared fixture; this app has no SCIM integration or token.
		FEATURE_SCIM: 'false',
		CSRF_TARGET_ORIGIN: 'https://app.example.test',
	});
	for (const key of [
		'SCIM_BEARER_TOKEN',
		'OAUTH_STATE_SECRET',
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
			ACCOUNT_MAIL_MAX_PENDING: '7',
			METRICS_TOKEN: 'captured-metrics-token-000000000000000000000000000000000000000000000000000',
		};

		// The coordinator takes the boot snapshot's timeout; the process value is never read.
		process.env.SHUTDOWN_TIMEOUT_MS = 'not-a-number';
		const boot = await serveApplication(() =>
			app.boot({
				mode: 'http',
				environment,
				server: { port: 0, hostname: '127.0.0.1' },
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
		// The account mail dispatcher takes its bound from the boot environment and reports drops.
		const scraped = await scrape.text();

		expect(scraped).toContain('strata_account_mail_max_pending 7\n');
		expect(scraped).toContain('strata_account_mail_dropped_total 0\n');

		const options = boot.context.container.resolve(HTTP_PERSISTENCE_OPTIONS);

		process.env.APP_URL = 'http://changed.example';
		const workspaceSelection = defined(options.workspaceSelection);

		expect(await workspaceSelection.resolveWorkspaceId('app.example.test')).toBe(1);
		expect(await workspaceSelection.resolveWorkspaceId('changed.example')).toBeNull();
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
	const { serveApplication } = await import('../../src/bootstrap/application/serve');

	const released = new Error('Application fixture disposal failed');

	const { app } = await fixture({
		register: {
			providers: [
				resourceService(createServiceToken<number>('disposal-fixture'), {
					create: () => ({
						name: 'fixture resource',
						open: () => ({ ok: true, value: 1 }),
						close() {
							throw released;
						},
					}),
				}),
			],
		},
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
			app.boot({
				mode: 'http',
				server: { port: 0, hostname: '127.0.0.1' },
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
	const { serveApplication } = await import('../../src/bootstrap/application/serve');

	const { app } = await fixture();

	let owner: Application | undefined;

	await expect(
		serveApplication(() =>
			app.boot({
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
	const boot = await app.boot({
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

test('a server that cannot bind after startup still closes every application resource', async () => {
	const { app } = await fixture();

	let started = false;

	let stopped = false;

	let owner: Application | undefined;

	const occupier = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });

	ok(occupier.port);
	await expect(
		app.boot({
			mode: 'http',
			server: { port: occupier.port, hostname: '127.0.0.1' },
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
	).rejects.toMatchObject({ code: 'EADDRINUSE' });
	await occupier.stop(true);
	expect(started).toBe(true);
	expect(stopped).toBe(true);
	ok(owner, 'Expected the application owner to be constructed');
	expect((await owner.completion).successful).toBe(true);
});

test("module models and abilities join the application's without central edits", async () => {
	class Note extends defineModel({
		table: 'note',
		fields: { id: field.number(), body: field.string() },
	}) {
		static $fillable = ['body'] as const;
		static $timestamps = false;
	}

	const { app, database } = await fixture({
		auth: defineAuth({ model: User, guards: ['api'], mfa: false }),
		register: {
			modules: [
				{
					name: 'notes',
					models: [Note],
					abilities: { member: ['notes:list'], admin: ['notes:delete'] },
					routes: defineRoutes({
						list: get('/notes', () => null, { auth: 'required', ability: 'notes:list' }),
						remove: get('/notes/remove', () => null, { auth: 'required', ability: 'notes:delete' }),
					}),
				},
			],
		},
	});

	process.env.TOKEN_HASH_PEPPER = TOKEN_PEPPER;
	await createAccountTables(connect(database));
	const native = connect(database);

	await native.unsafe('CREATE TABLE note (id SERIAL PRIMARY KEY, body TEXT NOT NULL)');
	const boot = await app.boot({
		mode: 'http',
		server: { port: 0, hostname: '127.0.0.1' },
		onConstructed: (owner) => {
			owners.push(owner);
		},
	});

	// The module's model is registered, with the same cache invalidation as an application model.
	const cache = boot.context.dependencies.cache.tags('note');

	expect(await cache.remember('recent', async () => 'cached', 60_000)).toBe('cached');
	await boot.invoke(
		{ kind: 'command', actor: { kind: 'system', policy: 'test.module-models' } },
		({ database }) =>
			database.transaction((selected) => selected.model(Note).create({ body: 'module' })),
	);
	expect(await cache.remember('recent', async () => 'fresh', 60_000)).toBe('fresh');

	// Member grants reach members and administrators; admin grants administrators only.
	const abilities = ['notes:list', 'notes:delete'];

	for (const [admin, removal] of [
		[false, 403],
		[true, 200],
	] as const) {
		const headers = { authorization: `Bearer ${await issueToken(native, { abilities, admin })}` };

		const visit = async (path: string) =>
			(await fetch(new URL(path, defined(boot.server).url), { headers })).status;

		expect(await visit('/api/v1/notes')).toBe(200);
		expect(await visit('/api/v1/notes/remove')).toBe(removal);
	}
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
		'Ability "audit:read" of module "first" is already granted by the framework; remove it from the module.',
	],
	[
		'an ability two modules declare',
		'two-abilities',
		'Ability "shared:list" is declared by module "first" and by module "second"; declare it in one place.',
	],
] as const)('a boot refuses %s before any migration', async (_label, conflict, message) => {
	class Shared extends defineModel({ table: 'shared', fields: { id: field.number() } }) {}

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
		register: { models: conflict === 'app-model' ? [Shared] : [], modules },
	});

	process.env.DATABASE_URL = UNOPENED_POSTGRES.url;
	await expect(app.boot({ migrate: true })).rejects.toThrow(message);
});

test("a module's workspace grants reach the workspace roles they name, through route authorization", async () => {
	const tickets: AppModule = {
		name: 'tickets',
		abilities: { member: ['tickets:list'], workspace: { admin: ['tickets:audit'] } },
		routes: defineRoutes({
			list: get('/tickets', () => ({ listed: true }), {
				auth: 'required',
				ability: 'tickets:list',
			}),
			audit: get('/tickets/audit', () => ({ audited: true }), {
				auth: 'required',
				ability: 'tickets:audit',
			}),
		}),
	};

	const { app, database } = await fixture({
		workspaces: { publicHost: async () => 7 },
		register: { modules: [tickets] },
		auth: defineAuth({
			model: User,
			guards: ['api'],
			mfa: false,
			workspaceGrants: { owner: ['workspace:manage'], admin: ['workspace:manage'], member: [] },
		}),
	});

	process.env.TOKEN_HASH_PEPPER = TOKEN_PEPPER;
	await createAccountSchema(app, migrationEnvironment(database), { rls: true });
	const native = connect(database);

	await native.unsafe("INSERT INTO workspaces (id, slug) VALUES (7, 'workspace')");
	const boot = await app.boot({
		mode: 'http',
		migrate: false,
		server: { port: 0, hostname: '127.0.0.1' },
		onConstructed(owner) {
			owners.push(owner);
		},
	});

	// The module's member grant reaches every workspace role; its workspace admin grant reaches
	// workspace administrators and owners, and is denied to a workspace member.
	for (const [role, audit] of [
		['member', 403],
		['admin', 200],
		['owner', 200],
	] as const) {
		const token = await issueToken(native, {
			abilities: ['tickets:list', 'tickets:audit'],
			workspace: { id: 7, role },
		});

		const visit = async (path: string) =>
			(
				await fetch(new URL(path, defined(boot.server).url), {
					headers: { host: 'workspace.example.test', authorization: `Bearer ${token}` },
				})
			).status;

		expect(await visit('/api/v1/tickets')).toBe(200);
		expect(await visit('/api/v1/tickets/audit')).toBe(audit);
	}
});

test.each([
	[
		'workspace abilities in an application without workspaces',
		undefined,
		{ workspace: { admin: ['tickets:audit'] } },
		undefined,
		'Module "tickets" grants workspace abilities, but the application has no workspaces, and so no workspace roles.',
	],
	[
		"a workspace ability the application's workspace grants hold",
		true,
		{ workspace: { admin: ['workspace:manage'] } },
		{ owner: ['workspace:manage'], admin: ['workspace:manage'], member: [] },
		'Ability "workspace:manage" is granted by a module and already by the application, through workspaceGrants or because owners and administrators always hold "workspace:manage"; declare it in one place.',
	],
	[
		'a workspace grant for the member role',
		true,
		{ workspace: { member: ['tickets:list'] } },
		{ owner: [], admin: [], member: [] },
		'workspace "member" is not admin or owner',
	],
	[
		'a workspace wildcard',
		true,
		{ workspace: { admin: ['*'] } },
		{ owner: [], admin: [], member: [] },
		'workspace.admin must list individual ability names',
	],
] as const)(
	'a boot refuses %s before any migration',
	async (_label, workspaces, abilities, workspaceGrants, message) => {
		Object.assign(process.env, { TOKEN_HASH_PEPPER: 'p'.repeat(32) });

		const { app } = await fixture({
			...(workspaces
				? {
						workspaces,
						auth: defineAuth({
							model: User,
							guards: ['api'],
							mfa: false,
							workspaceGrants,
						}),
					}
				: {}),
			register: { modules: [{ name: 'tickets', abilities: abilities as never }] },
		});

		unopenDatabases();
		await expect(app.boot({ migrate: true })).rejects.toThrow(message);
	},
);

test('a boot refuses workspaceGrants without workspaces before any migration', async () => {
	Object.assign(process.env, { TOKEN_HASH_PEPPER: 'p'.repeat(32) });

	const { app } = await fixture({
		auth: defineAuth({
			model: User,
			guards: ['api'],
			mfa: false,
			workspaceGrants: { owner: [], admin: [], member: [] },
		}),
	});

	unopenDatabases();
	await expect(app.boot({ migrate: true })).rejects.toThrow(
		'`workspaceGrants` adds abilities to workspace roles, which an application without workspaces does not have.',
	);
});

const BOOT_MODES = ['http', 'command', 'worker', 'outbox-worker'] as const;

test.each(
	BOOT_MODES.flatMap(
		(mode) =>
			[
				[mode, 'with', { owner: ['workspace:manage'], admin: [], member: [] }],
				[mode, 'without', undefined],
			] as const,
	),
)(
	"a boot in %s mode refuses a module's platform admin grant in an application with workspaces %s workspace grants",
	async (mode, _label, workspaceGrants) => {
		Object.assign(process.env, { TOKEN_HASH_PEPPER: 'p'.repeat(32) });

		const { app } = await fixture({
			workspaces: true,
			auth: defineAuth({ model: User, guards: ['api'], mfa: false, workspaceGrants }),
			register: {
				modules: [
					{ name: 'notes', abilities: { member: ['notes:list'] } },
					{ name: 'tickets', abilities: { admin: ['tickets:purge'], member: ['tickets:list'] } },
				],
			},
		});

		// A worker boot needs Redis configured before it composes anything.
		process.env.REDIS_URL = original.REDIS_URL ?? 'redis://redis:6379';
		unopenDatabases();
		await expect(app.boot({ mode, migrate: true })).rejects.toThrow(
			'Module "tickets" grants "tickets:purge" to the platform admin role, but the application uses workspace roles, so no workspace request carries them. Declare them under abilities.workspace.admin (workspace administrators and owners) or abilities.workspace.owner (owners only).',
		);
	},
);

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
		register: { jobs: [WorkerJob] },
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

	const boot = await app.boot({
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

		expect(await client.send('XLEN', [stream])).toBe(0);
		expect(boot.queueCapabilities.driver).toBe('redis');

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
		register: { jobs: [RetryJob] },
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
		const boot = await app.boot({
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
			await queueRetryCommand(String(withIdentity.id), () => shared as never, undefined);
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

			async submit(): Promise<Response> {
				await this.services.queue.dispatch(new ControllerJob(), { id: 7 });

				return Response.json({ queued: true });
			}
		}

		const module: AppModule = {
			name: 'controller.services',
			routes: defineRoutes({
				queued: get('/queued', [DispatchController, 'submit']),
			}),
			webRoutes: defineRoutes({ queued: get('/queued-web', [DispatchController, 'submit']) }),
		};

		const { app, database } = await fixture({
			frontend: 'react',
			register: { jobs: [ControllerJob], modules: [module] },
		});

		const boot = await app.boot({
			mode: 'http',
			...(selection === 'replacement'
				? {
						environment: testDatabaseEnvironment(database),
						testing: { services: [valueService(QUEUE_TOKEN, replacement)] },
					}
				: {}),
			providers: [
				{
					name: 'fixture.queue-owner',
					setup(scope) {
						const owner = scope.resolve(APPLICATION_QUEUE);

						const close = owner.close?.bind(owner);

						owner.close = () => {
							defaultCloses++;

							return close?.();
						};
					},
				},
			],
			server: { port: 0, hostname: '127.0.0.1' },
			onConstructed(owner) {
				owners.push(owner);
			},
		});

		try {
			ok(boot.server);
			for (const path of ['/api/v1/queued', '/queued-web']) {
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

test('an application that cannot be handed over after its start is stopped', async () => {
	const { app, database } = await fixture();

	const constructed: Application[] = [];

	await expect(
		app.boot({
			migrate: false,
			mode: 'command',
			environment: testDatabaseEnvironment(database),
			testing: {
				services: [
					service(URL_TOKEN, {
						lifetime: 'execution',
						create: () => () => 'https://example.test/',
					}),
				],
			},
			onConstructed(owner) {
				constructed.push(owner);
			},
		}),
	).rejects.toThrow('Service "application.url" is not registered.');
	expect(constructed.map(({ state }) => state.phase)).toEqual(['stopped']);
});

test('an externally owned queue replacement stays caller-managed after provider failure', async () => {
	let closes = 0;

	const replacement: QueueDispatcher & { close(): void | Promise<void> } = {
		async dispatch() {},
		close() {
			closes++;
		},
	};

	const failure = new Error('later service failed');

	const { app, database } = await fixture();

	await expect(
		app.boot({
			environment: testDatabaseEnvironment(database),
			testing: { services: [valueService(QUEUE_TOKEN, replacement)] },
			services: [
				service(createServiceToken<string>('fixture.failing'), {
					dependencies: [QUEUE_TOKEN],
					create: () => {
						throw failure;
					},
				}),
			],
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

	const { app, database } = await fixture();

	const boot = await app.boot({
		environment: testDatabaseEnvironment(database),
		testing: {
			services: [
				service(QUEUE_TOKEN, { dependencies: [APPLICATION_QUEUE], create: (managed) => managed }),
			],
		},
		providers: [
			{
				name: 'fixture.managed-queue',
				setup(scope) {
					queue = scope.resolve(APPLICATION_QUEUE);
					const close = queue.close?.bind(queue);

					queue.close = () => {
						closes++;

						return close?.();
					};
				},
			},
		],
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

	const policies: PolicyClass[] = [NotePolicy];

	const guarded = (path: `/${string}`, resource: string, action: string) =>
		get(path, () => new Response('visible'), { policy: { resource, action } });

	const { root, app } = await fixture({
		register: { policies },
		routes: {
			api: defineRoutes({
				notes: guarded('/notes', 'notes', 'viewAny'),
				denied: guarded('/denied', 'notes', 'create'),
				module: guarded('/module', 'module', 'viewAny'),
			}),
		},
	});

	// Changing the caller's list after composeApplication cannot replace a captured authorization decision.
	policies[0] = class NotePolicy extends Policy {};
	await mkdir(join(root, 'src/modules/policy'), { recursive: true });
	await writeFile(
		join(root, 'src/modules/policy/index.ts'),
		`import {Policy} from ${JSON.stringify(join(process.cwd(), 'src/core/auth/policy.ts'))};
class ModulePolicy extends Policy {static resource = 'module'; viewAny(){return true;}}
export default {name:"module-policy",policies:[ModulePolicy]};`,
	);
	const boot = await app.boot({
		mode: 'http',
		server: { port: 0, hostname: '127.0.0.1' },
		onConstructed(owner) {
			owners.push(owner);
		},
	});

	ok(boot.server);
	for (const [path, status] of [
		['/api/v1/notes', 200],
		['/api/v1/denied', 403],
		['/api/v1/module', 200],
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
		class NotePolicy extends Policy {}

		const { root, app } = await fixture({
			register: { policies: collision === 'application-module' ? [NotePolicy] : [] },
		});

		for (const name of collision === 'module-module' ? ['first', 'second'] : ['first']) {
			await mkdir(join(root, 'src/modules', name), { recursive: true });
			await writeFile(
				join(root, 'src/modules', name, 'index.ts'),
				`import {Policy} from ${JSON.stringify(join(process.cwd(), 'src/core/auth/policy.ts'))};
class NotePolicy extends Policy {}
export default {name:"${name}",policies:[NotePolicy]};`,
			);
		}

		let transported = false;

		await expect(
			app.boot({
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
		).rejects.toThrow(
			collision === 'application-module'
				? 'Duplicate policy "notes" in register.policies[0] and module "first".'
				: 'Duplicate policy "notes" in module "first" and module "second".',
		);
		expect(transported).toBe(false);
	},
);

test('a listed kind is not discovered, even when its list is empty', async () => {
	const { root, app } = await fixture({
		register: {
			models: [],
			policies: [],
			modules: [],
			jobs: [],
			listeners: [],
			providers: [],
			schedule: () => {},
		},
	});

	for (const file of [
		'src/models/poison.ts',
		'src/policies/poison.ts',
		'src/modules/poison/index.ts',
		'src/jobs/poison.ts',
		'src/listeners/poison.ts',
		'src/providers/poison.ts',
		'src/schedule.ts',
	]) {
		await mkdir(dirname(join(root, file)), { recursive: true });
		await writeFile(join(root, file), 'throw new Error("discovery must not run");');
	}

	const boot = await app.boot({
		mode: 'command',
		onConstructed(owner) {
			owners.push(owner);
		},
	});

	await boot.schedule();
	expect(boot.registry.names()).not.toContain('poison');
	expect((await boot.application.stop()).successful).toBe(true);
});

test('boot owns filtered HTTP and command logs through flush and explicit sink closure', async () => {
	const lines: string[] = [];

	let closed = 0;

	const { app } = await fixture({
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
		routes: {
			api: defineRoutes({
				probe: get('/log-probe', async () => {
					await Promise.resolve();
					appLogger.debug('filtered request');
					appLogger.warn('request warning');

					return new Response('ok');
				}),
			}),
		},
	});

	const environment = { ...process.env, LOG_LEVEL: 'info' };

	const boot = await app.boot({
		mode: 'http',
		environment,
		server: { port: 0, hostname: '127.0.0.1' },
	});

	owners.push(boot.application);
	environment.LOG_LEVEL = 'debug';
	ok(boot.server);
	const querySecret = 'fixture-query-redaction-marker';

	expect(
		(
			await fetch(new URL(`/api/v1/log-probe?secret=${querySecret}`, boot.server.url), {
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
		route: '/api/v1/log-probe',
		workspaceId: 1,
	});
	expect(JSON.parse(lines[1] ?? '{}').workspaceId).toBe(1);
	expect(lines.join('')).not.toContain(querySecret);
	expect(closed).toBe(1);
});

test('an application without an account directory has no account commands', async () => {
	const { app } = await fixture();

	expect(app.accountCommands).toBeUndefined();
});

test('account commands provision the first admin and rotate its email through a command boot', async () => {
	const { definition, root, database } = await fixture();

	const connection = connect(database);

	const keys = { old: '11'.repeat(32), new: '22'.repeat(32) };

	const keyring = (activeKeyId: 'old' | 'new') =>
		JSON.stringify({ version: 2, activeKeyId, encryptionKeys: keys, lookupKey: 'f1'.repeat(32) });

	const withAccounts = (selection: { readonly mfa: boolean }) =>
		composeApplication(
			{
				...definition,
				auth: defineAuth({ model: User, guards: ['api'], encryptEmail: true, ...selection }),
			},
			{ root },
		);

	// Provisioning needs both forms of assurance to complete an administrator.
	expect(withAccounts({ mfa: false }).accountCommands?.provisionInitialAdmin).toBeUndefined();
	const app = withAccounts({ mfa: true });

	const { accountCommands, rotateEncryption } = app;

	await createAccountTables(connect(database));

	ok(accountCommands?.provisionInitialAdmin);
	expect(accountCommands.workspaceRequired).toBe(false);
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

	expect(await rotateEncryption(rotated)).toBe(1);
	const [current] = await connection.unsafe<{ email: string }[]>('SELECT email FROM users');

	expect(current?.email).not.toBe(stored?.email);
	// A rerun finds every row current and rewrites nothing.
	expect(await rotateEncryption(rotated)).toBe(0);
	// The one-time claim row refuses a second provisioning before it reads any account.
	await expect(
		accountCommands.provisionInitialAdmin(
			{ email: 'second@example.test', name: 'Second', password: 'Provision!Password123' },
			rotated,
		),
	).rejects.toThrow('The one-time initial admin has already been provisioned.');
	expect((await connection.unsafe('SELECT id FROM users')).length).toBe(1);
});
