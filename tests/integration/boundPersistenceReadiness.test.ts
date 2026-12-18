import { test } from 'bun:test';
import assert from 'node:assert/strict';

import { resourceService } from '@getstrata/core/contracts/services';
import type { ServiceToken } from '@getstrata/core/contracts/token';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import type { CheckoutOptions, RawPool, SqlStatement } from '@getstrata/core/database/driverPorts';
import { postgresDialect } from '@getstrata/core/database/sqlDialects';
import { createApplication } from '@getstrata/core/runtime/application';
import { POSTGRES_SERVER_VERSION_SQL } from '@getstrata/core/tenant/enableTenantRls';

import { createDatabaseReadinessBindings } from '../../src/bootstrap/databaseReadiness';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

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
			driver: 'pgsql',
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
			driver: 'pgsql',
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
