/** A boot refuses in one order, whatever else is wrong, and leaves nothing open behind it. */
import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SQL } from 'bun';

import { resourceService, service, valueService } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import type { ApplicationQueue } from '#core/queue/index';

import type { BootMode, BootstrapOptions } from '../../src/bootstrap/application/boot';
import { composeApplication } from '../../src/bootstrap/application/compose';
import type { ApplicationInput } from '../../src/bootstrap/application/definition';
import { OPERATIONS_INVOKE } from '../../src/bootstrap/application/persistence';
import { APPLICATION_QUEUE } from '../../src/bootstrap/application/services';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { defineRoutes, get } from '../../src/bootstrap/routes';
import { User } from '../helpers/definedUser';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { withMigrationPostgres } from '../helpers/migrationPostgres';
import { createOperationsRole } from '../helpers/operationsRole';

/** A Redis that says it has this version, and how many clients are connected to it. */
function redisSaying(version: string) {
	let clients = 0;

	const listener = Bun.listen({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			open: () => void clients++,
			close: () => void clients--,
			data(socket) {
				socket.write(
					`%2\r\n$6\r\nserver\r\n$5\r\nredis\r\n$7\r\nversion\r\n$${version.length}\r\n${version}\r\n`,
				);
			},
		},
	});

	return {
		url: `redis://127.0.0.1:${listener.port}`,
		clients: () => clients,
		stop: () => listener.stop(true),
	};
}

async function eventually(probe: () => Promise<number> | number): Promise<number> {
	let left = await probe();

	for (let round = 0; left > 0 && round < 100; round++) {
		await Bun.sleep(20);
		left = await probe();
	}

	return left;
}

function withWorld(
	redisVersion: string,
	work: (world: {
		root: string;
		environment: Readonly<Record<string, string>>;
		owner: SQL;
		redis: ReturnType<typeof redisSaying>;
		/** Connections and Redis clients the boots have left open. */
		left: () => Promise<{ connections: number; clients: number }>;
	}) => Promise<void>,
) {
	return withMigrationPostgres(async ({ url, runtimeUrl, name }) => {
		const root = await mkdtemp(join(tmpdir(), 'strata-boot-phases-'));

		const owner = new SQL(url, { max: 1 });

		const redis = redisSaying(redisVersion);

		const operations = await createOperationsRole(url);

		// The fixture's own connections are older; one of them may still be closing.
		const [{ since }] = await owner`SELECT clock_timestamp()::text AS since`;

		const connections = async () =>
			(
				await owner`SELECT 1 FROM pg_stat_activity WHERE datname = ${name} AND backend_start > ${since}::timestamptz`
			).length;

		try {
			await mkdir(join(root, 'src/db/migrations'), { recursive: true });
			await work({
				root,
				owner,
				redis,
				environment: {
					APP_ENV: 'development',
					APP_URL: 'http://localhost:3000',
					DATABASE_URL: runtimeUrl,
					MIGRATION_DATABASE_URL: url,
					OPERATIONS_DATABASE_URL: operations.url,
					CACHE_DRIVER: 'array',
					QUEUE_DRIVER: 'sync',
					MAIL_DRIVER: 'log',
					SIGNED_URL_SECRET: 'test-application-signed-secret-of-sufficient-length',
					KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
				},
				left: async () => ({
					connections: await eventually(connections),
					clients: await eventually(redis.clients),
				}),
			});
		} finally {
			redis.stop();
			await owner.unsafe(`DROP OWNED BY ${operations.role}`);
			await operations.drop();
			await owner.close();
			await rm(root, { recursive: true, force: true });
		}
	}, 'boot_phases');
}

const auth = (encryptEmail: boolean) =>
	defineAuth({ model: User, guards: ['api'], mfa: false, encryptEmail });

const accountSchema = (rls: boolean) => `
import { createAccountSchemaMigration } from ${JSON.stringify(join(import.meta.dir, '../../src/bootstrap/auth/accountSchema.ts'))};
export default createAccountSchemaMigration('0001_account_schema', { rls: ${rls} });
`;

test('a boot refuses settings, declarations, Redis, migrations, the operations login and stored addresses in that order', () =>
	withWorld('7.0.0', async ({ root, environment, owner, redis, left }) => {
		const lines: string[] = [];

		let created = 0;

		const application = (register: ApplicationInput['register'] = {}) =>
			composeApplication(
				{
					name: 'test',
					workspaces: true,
					auth: auth(true),
					routes: { api: defineRoutes({ here: get('/here', () => 'here') }) },
					logging: { sink: { write: (line) => void lines.push(line) } },
					register: {
						providers: [
							service(createServiceToken<number>('witness'), { create: () => ++created }),
						],
						...register,
					},
				},
				{ root },
			);

		// Two modules grant the same ability.
		const conflicting = application({
			modules: [
				{ name: 'first', abilities: { member: ['shared:list'] } },
				{ name: 'second', abilities: { member: ['shared:list'] } },
			],
		});

		const sound = application();

		const refusal = async (
			app: typeof sound,
			overrides: Readonly<Record<string, string>>,
			migrate = true,
		): Promise<string> => {
			const failure = await app
				.boot({
					mode: 'http',
					migrate,
					environment: { ...environment, ...overrides },
					server: { port: 0, hostname: '127.0.0.1' },
				})
				.then(
					async (boot) => {
						await boot.application.stop();

						return 'started';
					},
					(error: Error) => error.message,
				);

			// Whatever refused, nothing of the boot is open and no service of the application was made.
			expect(await left()).toEqual({ connections: 0, clients: 0 });
			expect(created).toBe(failure === 'started' ? 1 : 0);

			return failure;
		};

		const broken = join(root, 'src/db/migrations/0000_broken.ts');

		await writeFile(broken, "throw new Error('This migration file is broken.');");
		const old = { REDIS_URL: redis.url };

		expect(await refusal(conflicting, { ...old, PORT: 'eighty' })).toContain('PORT');
		expect(await refusal(conflicting, old)).toContain('shared:list');
		expect(await refusal(sound, old)).toContain('Strata requires Redis');
		expect(await refusal(sound, {})).toContain('Migration 0000_broken.ts failed to load');

		await rm(broken);
		await writeFile(join(root, 'src/db/migrations/0001_account_schema.ts'), accountSchema(true));
		await sound.migrations.migrate(environment);
		await owner`INSERT INTO users (name, email, email_lookup, password) VALUES ('Plain', 'plain@example.test', 'plain@example.test', 'unused')`;

		const operator = new URL(environment.OPERATIONS_DATABASE_URL ?? '').username;

		// It could not read the accounts either.
		await owner.unsafe(
			`ALTER ROLE ${operator} NOBYPASSRLS; REVOKE SELECT ON users FROM ${operator}`,
		);
		expect(await refusal(sound, {}, false)).toContain('the login lacks BYPASSRLS');
		await owner.unsafe(`ALTER ROLE ${operator} BYPASSRLS`);
		expect(await refusal(sound, {}, false)).toContain('Cannot read accounts at start');
		await owner.unsafe(`GRANT SELECT ON users TO ${operator}`);
		expect(await refusal(sound, {}, false)).toContain('users.email holds addresses in plaintext');

		await owner`DELETE FROM users`;
		expect(await refusal(sound, {}, false)).toBe('started');
	}));

test.each([
	['the runtime login of one without workspaces', undefined, 'GRANT SELECT (id, email) ON users'],
	['the operations login', true, 'started'],
] as const)('a boot over plaintext addresses that %s may not read', (_, workspaces, outcome) =>
	withWorld('7.0.0', async ({ root, environment: all, owner, left }) => {
		const { OPERATIONS_DATABASE_URL: operations = '', ...rest } = all;

		const environment: Readonly<Record<string, string>> = workspaces ? all : rest;

		const application = composeApplication(
			{ name: 'test', workspaces, auth: auth(false), logging: { sink: { write: () => {} } } },
			{ root },
		);

		await writeFile(
			join(root, 'src/db/migrations/0001_account_schema.ts'),
			accountSchema(workspaces === true),
		);
		await application.migrations.migrate(environment);

		const login = new URL(workspaces ? operations : (rest.DATABASE_URL ?? '')).username;

		await owner.unsafe(`REVOKE SELECT ON users FROM ${login}`);

		const answer = await application
			.boot({
				mode: 'http',
				environment,
				server: { port: 0, hostname: '127.0.0.1' },
			})
			.then(
				async (boot) => {
					await boot.application.stop();

					return 'started';
				},
				(error: Error) => error.message,
			);

		expect(answer).toContain(outcome);
		expect(await left()).toEqual({ connections: 0, clients: 0 });
	}),
);

/** Boot options that fail in the phase which reads `name` of them. */
const failingAt = <T extends object>(name: string, value: T): T =>
	Object.defineProperty({ ...value }, name, {
		enumerable: true,
		get() {
			throw new Error(`No ${name}.`);
		},
	});

test('whichever phase fails, all that the boot had opened is closed and its log is written', () =>
	withWorld('unknown', async ({ root, environment, redis, left }) => {
		const events: string[] = [];

		const occupied = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });

		const application = composeApplication(
			{
				name: 'test',
				workspaces: true,
				auth: auth(false),
				routes: { api: defineRoutes({ here: get('/here', () => 'here') }) },
				logging: {
					closeSink: true,
					sink: {
						write: (line) => void events.push(String(JSON.parse(line).message)),
						close: () => void events.push('log closed'),
					},
				},
				register: {
					providers: [
						resourceService(createServiceToken<string>('witness'), {
							create: () => ({
								name: 'witness',
								open() {
									events.push('opened');

									return { ok: true as const, value: 'witness' };
								},
								close: () => void events.push('closed'),
							}),
						}),
					],
				},
			},
			{ root },
		);

		await writeFile(join(root, 'src/db/migrations/0001_account_schema.ts'), accountSchema(true));
		await application.migrations.migrate(environment);

		const dispatcher = {
			dispatch: async () => {
				throw new Error('Nothing is dispatched.');
			},
		};

		const queue: ApplicationQueue = {
			...dispatcher,
			capabilities: failingAt('driver', {
				driver: 'sync',
				dispatcher,
				failedJobs: { retryFailedJob: dispatcher.dispatch },
			}),
			close: () => {},
		};

		/** What a boot of tests runs against. */
		const testDatabase = {
			APP_ENV: 'test',
			APP_DATABASE_URL: environment.DATABASE_URL ?? '',
			TEST_DATABASE_URL: environment.DATABASE_URL ?? '',
			TEST_MIGRATION_DATABASE_URL: environment.MIGRATION_DATABASE_URL ?? '',
		};

		const failures: ReadonlyArray<{
			message: string;
			options: (base: BootstrapOptions) => BootstrapOptions;
			/** The boot had written its first line by then. */
			logged?: false;
			/** The services of the application had been opened by then. */
			opened: boolean;
		}> = [
			{
				message: 'PORT',
				options: (base) => ({ ...base, environment: { ...base.environment, PORT: 'eighty' } }),
				logged: false,
				opened: false,
			},
			{
				message: 'queue:work requires REDIS_URL.',
				options: () => ({ mode: 'worker', environment }),
				logged: false,
				opened: false,
			},
			{ message: 'No services.', options: (base) => failingAt('services', base), opened: false },
			{ message: 'No providers.', options: (base) => failingAt('providers', base), opened: false },
			{
				message: 'No provider boots.',
				options: (base) => ({
					...base,
					providers: [
						{
							name: 'last',
							setup: () => {},
							boot() {
								throw new Error('No provider boots.');
							},
						},
					],
				}),
				opened: true,
			},
			{
				message: String(occupied.port),
				options: (base) => ({
					...base,
					server: { port: occupied.port ?? 0, hostname: '127.0.0.1' },
				}),
				opened: true,
			},
			{
				message: 'No driver.',
				options: (base) => ({
					...base,
					environment: { ...base.environment, ...testDatabase },
					testing: { services: [valueService(APPLICATION_QUEUE, queue)] },
				}),
				opened: true,
			},
		];

		try {
			for (const { message, options, logged = true, opened } of failures) {
				events.length = 0;

				await expect(
					application.boot(
						options({
							mode: 'http',
							environment: { ...environment, REDIS_URL: redis.url },
							server: { port: 0, hostname: '127.0.0.1' },
						}),
					),
				).rejects.toThrow(message);
				expect(await left(), message).toEqual({ connections: 0, clients: 0 });
				expect(events.includes('Redis server version could not be checked at boot.'), message).toBe(
					logged,
				);
				expect(
					events.filter((event) => event === 'opened' || event === 'closed'),
					message,
				).toEqual(opened ? ['opened', 'closed'] : []);
				expect(
					events.filter((event) => event === 'log closed'),
					message,
				).toHaveLength(1);
			}
		} finally {
			await occupied.stop(true);
		}
	}));

test('a log that cannot be closed does not hide why the boot failed', () =>
	withWorld('unknown', async ({ root, environment }) => {
		const application = composeApplication(
			{
				name: 'test',
				logging: {
					closeSink: true,
					sink: {
						write: () => {},
						close: () => {
							throw new Error('The log stays open.');
						},
					},
				},
			},
			{ root },
		);

		await expect(
			application.boot(
				failingAt('services', { environment: { ...environment, OPERATIONS_DATABASE_URL: '' } }),
			),
		).rejects.toThrow('No services.');
	}));

test.each<[mode: BootMode, poolMax: number, runtime: number, operations: number]>([
	['http', 8, 8, 5],
	['http', 2, 2, 2],
	['outbox-worker', 8, 8, 8],
	['command', 8, 8, 8],
])(
	'a boot for %s with DB_POOL_MAX=%i opens at most %i connections, and %i of the operations login',
	(mode, poolMax, runtime, operations) =>
		withWorld('7.0.0', async ({ root, environment, owner }) => {
			const boot = await composeApplication(
				{ name: 'test', workspaces: true, logging: { sink: { write: () => {} } } },
				{ root },
			).boot({
				mode,
				environment: { ...environment, DB_POOL_MAX: String(poolMax) },
				server: { port: 0, hostname: '127.0.0.1' },
			});

			const operate = await boot.application.run((scope) => scope.resolve(OPERATIONS_INVOKE));

			/** The connections of a login while more work waits than its pool has. */
			const opened = async (invoke: typeof operate, url: string | undefined) => {
				const login = new URL(url ?? '').username;

				const waiting = async (): Promise<number> =>
					(
						await owner`SELECT 1 FROM pg_stat_activity WHERE usename = ${login} AND wait_event = 'advisory'`
					).length;

				await owner`SELECT pg_advisory_lock(1)`;
				const work = Array.from({ length: poolMax + 3 }, () =>
					invoke({ kind: 'command' }, ({ database }) =>
						database.execute({ text: 'SELECT pg_advisory_xact_lock_shared(1)', params: [] }),
					),
				);

				let connections = 0;

				// Every connection that the pool opens comes to wait for the lock, and stays.
				for (let settled = 0; settled < 5; settled++) {
					await Bun.sleep(40);
					const count = await waiting();

					settled = count && count === connections ? settled : -1;
					connections = count;
				}

				await owner`SELECT pg_advisory_unlock(1)`;
				await Promise.all(work);

				return connections;
			};

			try {
				expect(await opened(boot.invoke, environment.DATABASE_URL)).toBe(runtime);
				expect(await opened(operate, environment.OPERATIONS_DATABASE_URL)).toBe(operations);
			} finally {
				await boot.application.stop();
			}
		}),
);
