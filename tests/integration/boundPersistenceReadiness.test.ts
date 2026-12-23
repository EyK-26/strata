import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { resourceService } from '@getstrata/core/contracts/services';
import type { ServiceToken } from '@getstrata/core/contracts/token';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import type { CheckoutOptions, RawPool, SqlStatement } from '@getstrata/core/database/driverPorts';
import { postgresDialect } from '@getstrata/core/database/sqlDialects';
import { createApplication } from '@getstrata/core/runtime/application';
import {
	grantPostgresAppRolePrivileges,
	POSTGRES_SERVER_VERSION_SQL,
} from '@getstrata/core/tenant/enableTenantRls';
import { SQL } from 'bun';

import {
	createDatabaseReadinessBindings,
	createTenantSchemaCheck,
	migrationInventoryCheck,
} from '../../src/bootstrap/databaseReadiness';
import { quoteSqlIdentifier } from '../../src/core/tenant/postgresAppRole';
import {
	isolatedConnection,
	UNOPENED_POSTGRES,
	withIsolatedPostgres,
} from '../helpers/isolatedPostgres';
import { withMigrationPostgres } from '../helpers/migrationPostgres';
import {
	createNativePersistenceApplication,
	sessionSql,
} from '../helpers/nativePersistenceApplication';

test('database readiness verifies every named migration and any pinned checksum', () =>
	withIsolatedPostgres(async (database) => {
		const app = await createNativePersistenceApplication({
			default: 'main',
			connections: { main: isolatedConnection(database) },
		});

		const checksum = 'a'.repeat(64);

		const check = migrationInventoryCheck([
			{ name: '001_accounts', checksum },
			{ name: '002_members' },
		]);

		expect(createTenantSchemaCheck({ TENANCY_DRIVER: 'none' })).toBeUndefined();

		try {
			await app.run(async (db) => {
				expect(await migrationInventoryCheck([])(db)).toBe(true);
				const sql = sessionSql(db);

				await sql.unsafe(
					'CREATE TABLE framework_migrations (name text PRIMARY KEY, checksum text)',
				);
				await sql.unsafe(
					"INSERT INTO framework_migrations VALUES ('001_accounts', $1), ('003_unrelated', NULL)",
					[checksum],
				);
				expect(await check(db)).toBe(false);
				await sql.unsafe("INSERT INTO framework_migrations VALUES ('002_members', NULL)");
				expect(await check(db)).toBe(true);
				await sql.unsafe(
					"UPDATE framework_migrations SET checksum = 'changed' WHERE name = '001_accounts'",
				);
				expect(await check(db)).toBe(false);
			});
		} finally {
			await app.close();
		}
	}, 'readiness_migrations'));

test('database readiness refuses a reachable unisolated relation before admitting transport', () =>
	withMigrationPostgres(async (database) => {
		const admin = new SQL(database.url);

		const role = new URL(database.runtimeUrl).username;

		const environment = { TENANCY_DRIVER: 'rls', APP_DATABASE_URL: database.runtimeUrl };

		let admissions = 0;

		const startup = () =>
			createApplication({
				providers: [],
				services: [
					...createDatabaseBindings({
						default: 'main',
						connections: { main: { url: database.runtimeUrl } },
					}),
					...createDatabaseReadinessBindings(
						'main',
						environment,
						createTenantSchemaCheck(environment),
					),
				],
				transports: [
					{
						name: 'observe startup admission',
						setup: () => {
							admissions++;
						},
					},
				],
			});

		try {
			await grantPostgresAppRolePrivileges(admin, { database: database.name, role, rls: true });
			await admin.unsafe(`CREATE TABLE public.readiness_private (tenant_id int);
				GRANT SELECT ON public.readiness_private TO ${quoteSqlIdentifier(role)}`);

			const refused = startup();

			try {
				await assert.rejects(refused.start());
				const diagnostics = refused.state.errors.flatMap(({ error }) =>
					error instanceof Error ? [error.message] : [],
				);

				expect(diagnostics).toContain(
					'PostgreSQL tenant schema validation failed: readiness_private (table without forced row-level security or explicit shared ownership). See the tenancy guide.',
				);
				expect(admissions).toBe(0);
			} finally {
				expect((await refused.stop()).successful).toBe(true);
			}

			await admin.unsafe(
				`REVOKE SELECT ON public.readiness_private FROM ${quoteSqlIdentifier(role)}`,
			);
			const accepted = startup();

			try {
				await accepted.start();
				expect(admissions).toBe(1);
			} finally {
				expect((await accepted.stop()).successful).toBe(true);
			}
		} finally {
			await admin.close();
		}
	}, 'readiness_schema'));

test('BP7 settled startup readiness failure blocks transport and closes its already-owned pool once', async () => {
	let queries = 0;

	let poolCloses = 0;

	let transports = 0;

	const failure = new Error('Settled readiness query failure');

	const bindings = createDatabaseBindings({
		default: 'main',
		connections: { main: UNOPENED_POSTGRES },
	});

	const resource = bindings.find((declaration) => declaration.kind === 'resource');

	assert.ok(resource);
	// Explicit synthetic native rejection; startup graph and journal ownership remain real.
	const pool: RawPool = {
		dialect: postgresDialect,
		capabilities: Object.freeze({
			transactions: true,
			savepoints: true,
			rowLocks: false,
			postgresRls: false,
			cancellableCheckout: false,
			observableCheckout: false,
			isolatedDiscard: false,
		}),
		async execute<Row>(
			_statement: SqlStatement,
			options?: Pick<CheckoutOptions, 'signal'>,
		): Promise<readonly Row[]> {
			assert.ok(options?.signal instanceof AbortSignal);
			queries++;
			throw failure;
		},
		async checkout() {
			throw new Error('Readiness must not enter business transaction checkout');
		},
		close() {
			poolCloses++;
		},
	};

	const app = createApplication({
		providers: [],
		services: [...bindings, ...createDatabaseReadinessBindings('main', {})],
		overrides: [
			resourceService(resource.token as ServiceToken<RawPool>, {
				lifetime: 'application',
				dependencies: resource.dependencies,
				create: () => ({
					name: 'readiness protocol pool',
					open: () => ({ ok: true, value: pool }),
					close: (owned) => owned.close(),
				}),
			}),
		],
		transports: [
			{
				name: 'must not admit after failed readiness',
				setup: () => {
					transports++;
				},
			},
		],
	});

	try {
		await assert.rejects(app.start());
		const stopped = await app.stop();

		assert.equal(queries, 1);
		assert.equal(transports, 0);
		assert.equal(
			poolCloses,
			1,
			'A settled non-acquiring readiness failure cannot fabricate unknown ownership and retain its actual pool',
		);
		assert.deepEqual(stopped.snapshot.retainedResources, []);
		assert.equal(stopped.successful, true);
		await app.stop();
		assert.equal(poolCloses, 1);
	} finally {
		await app.stop();
	}
});

async function startWithServerVersion(serverVersionNum: string): Promise<{
	readonly error: unknown;
	readonly transports: number;
	readonly statements: readonly string[];
}> {
	const statements: string[] = [];

	let transports = 0;

	const bindings = createDatabaseBindings({
		default: 'main',
		connections: { main: UNOPENED_POSTGRES },
	});

	const resource = bindings.find((declaration) => declaration.kind === 'resource');

	assert.ok(resource);
	// Synthetic server version: no PostgreSQL 18 or 20 server runs in the test environment.
	const pool: RawPool = {
		dialect: postgresDialect,
		capabilities: Object.freeze({
			transactions: true,
			savepoints: true,
			rowLocks: false,
			postgresRls: false,
			cancellableCheckout: false,
			observableCheckout: false,
			isolatedDiscard: false,
		}),
		async execute<Row>(statement: SqlStatement): Promise<readonly Row[]> {
			statements.push(statement.text);

			return [{ server_version_num: serverVersionNum }] as Row[];
		},
		async checkout() {
			throw new Error('Readiness must not enter business transaction checkout');
		},
		close() {},
	};

	const app = createApplication({
		providers: [],
		services: [...bindings, ...createDatabaseReadinessBindings('main', {})],
		overrides: [
			resourceService(resource.token as ServiceToken<RawPool>, {
				lifetime: 'application',
				dependencies: resource.dependencies,
				create: () => ({
					name: 'server version pool',
					open: () => ({ ok: true, value: pool }),
					close: (owned) => owned.close(),
				}),
			}),
		],
		transports: [
			{
				name: 'admitted only on a supported server',
				setup: () => {
					transports++;
				},
			},
		],
	});

	let error: unknown;

	try {
		await app.start();
	} catch (caught) {
		error = caught;
	} finally {
		await app.stop();
	}

	return { error, transports, statements };
}

test('startup readiness refuses PostgreSQL majors older than 19 before admitting transport', async () => {
	for (const [version, major] of [
		['170006', 17],
		['180004', 18],
	] as const) {
		const outcome = await startWithServerVersion(version);

		assert.equal(outcome.transports, 0, `PostgreSQL ${major} must not admit transport`);
		assert.match(
			String((outcome.error as { cause?: unknown })?.cause ?? outcome.error),
			new RegExp(`Strata requires PostgreSQL 19 or newer; the server runs PostgreSQL ${major}\\.`),
		);
		assert.deepEqual(outcome.statements, [POSTGRES_SERVER_VERSION_SQL]);
	}
});

test('startup readiness admits transport on PostgreSQL 19 and every later major', async () => {
	for (const version of ['190000', '190004', '200000', '210000']) {
		const outcome = await startWithServerVersion(version);

		assert.equal(outcome.error, undefined, `PostgreSQL ${version} must be accepted`);
		assert.equal(outcome.transports, 1);
		assert.deepEqual(outcome.statements, [POSTGRES_SERVER_VERSION_SQL]);
	}
});

test('HTTP startup with file migrations rejects incomplete migration history before transport admission', () =>
	withMigrationPostgres(async (database) => {
		const admin = new SQL(database.url);

		let admissions = 0;

		const start = () =>
			createApplication({
				providers: [],
				services: [
					...createDatabaseBindings({
						default: 'main',
						connections: { main: { url: database.runtimeUrl } },
					}),
					...createDatabaseReadinessBindings('main', {}, undefined, true),
				],
				transports: [
					{
						name: 'check admission',
						setup: () => {
							admissions++;
						},
					},
				],
			});

		try {
			const fresh = start();

			try {
				await fresh.start();
				expect(admissions).toBe(1);
			} finally {
				await fresh.stop();
			}
			await admin.unsafe(
				'CREATE TABLE public.framework_migrations(name text PRIMARY KEY, batch int, run_on timestamptz)',
			);
			const incomplete = start();

			try {
				await assert.rejects(incomplete.start());
				expect(
					incomplete.state.errors.map(({ error }) => (error instanceof Error ? error.message : '')),
				).toContainEqual(
					expect.stringMatching(/Incomplete framework_migrations.*checksum.*application_order/),
				);
				expect(admissions).toBe(1);
			} finally {
				await incomplete.stop();
			}
			await admin.unsafe(
				'ALTER TABLE public.framework_migrations ADD COLUMN checksum TEXT, ADD COLUMN application_order BIGINT GENERATED BY DEFAULT AS IDENTITY UNIQUE',
			);
			const supported = start();

			try {
				await supported.start();
				expect(admissions).toBe(2);
			} finally {
				await supported.stop();
			}
		} finally {
			await admin.close();
		}
	}, 'incomplete_history_boot'));
