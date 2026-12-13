import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';

import * as Core from '@getstrata/core';
// M3b2a internal bookkeeping proof uses the existing canonical private subpath.
import { CORE_EXECUTION_OPERATIONS_TOKEN } from '@getstrata/core/contracts/executionOperations';
import {
	CORE_EXECUTION_OWNERSHIP_TOKEN,
	type Joined,
	type OwnedBoundary,
	type OwnedExecution,
} from '@getstrata/core/contracts/executionOwnership';
import { createTransactionAcquisitionMetrics } from '@getstrata/core/database/acquisitionMetrics';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { PersistenceError } from '@getstrata/core/database/errors';
// M3b1 installed compiler imports; existing public package entrypoints.
import { buildSelectQuery } from '@getstrata/core/database/query';
import type { DatabaseSession, TransactionSession } from '@getstrata/core/database/session';
import { defineTable } from '@getstrata/core/database/table';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { errorResponse } from '@getstrata/core/http/response';
import { type CommandScope, createApplication } from '@getstrata/core/runtime/application';
import { SQL } from 'bun';

assert.equal(Core.DATABASE_SESSION_TOKEN, DATABASE_SESSION_TOKEN);
assert.equal(Core.PersistenceError, PersistenceError);
assert.equal(Core.createTransactionAcquisitionMetrics, createTransactionAcquisitionMetrics);
assert.equal('CORE_EXECUTION_OWNERSHIP_TOKEN' in Core, false);
assert.equal('DATABASE_MANAGER_TOKEN' in Core, false);
const paths: string[] = [];
for (const entry of [
	'@getstrata/core',
	'@getstrata/core/database/bindings',
	'@getstrata/core/database/errors',
	'@getstrata/core/database/acquisitionMetrics',
	'@getstrata/core/http/response',
	'@getstrata/core/database/session',
	'@getstrata/core/database/tokens',
	'@getstrata/core/runtime/application',
]) {
	const path = await realpath(new URL(import.meta.resolve(entry)));
	assert.ok(path.startsWith(`${process.cwd()}/node_modules/@getstrata/core/`), path);
	paths.push(path);
}
// These compile in the external application, without repository tsconfig aliases.
function publicTypes(db: DatabaseSession, tx: TransactionSession) {
	const tenancy: Core.TenancyDriver[] = ['none', 'rls'];

	// @ts-expect-error Installed public declarations reject retired column-only tenancy.
	tenancy.push('column');
	const result: Promise<readonly { value: number }[]> = db.execute<{ value: number }>({
		text: 'SELECT 1 AS value',
		params: [],
	});
	// biome-ignore lint/suspicious/noConfusingVoidType: assert the public synchronous registration return type.
	const registration: void = tx.afterCommit(() => {});
	// @ts-expect-error Transaction sessions cannot switch pool.
	tx.connection('secondary');
	// @ts-expect-error Rollback intent takes no arbitrary value/reason.
	tx.requestRollback('reason');
	// @ts-expect-error No raw pool lifetime methods are exposed.
	db.close();
	db.transaction(() => 1, { isolation: 'serializable', readOnly: true });
	// @ts-expect-error Only PostgreSQL transaction isolation levels are accepted.
	db.transaction(() => 1, { isolation: 'snapshot' });
	// @ts-expect-error String flags cannot change the transaction mode.
	db.transaction(() => 1, { readOnly: 'false' });
	// @ts-expect-error Statement parameter snapshots are readonly.
	db.execute({ text: 'SELECT 1', params: [] }).then((rows) => rows.push({}));
	createDatabaseBindings({
		default: 'x',
		// @ts-expect-error Unsupported driver-specific configuration.
		connections: { x: { driver: 'sqlite', filename: ':memory:', max: 1 } },
	});
	return { result, registration, tenancy };
}
void publicTypes;
// M3b2a external strict contracts; this function is never executed.
function installedBookkeepingTypes(
	boundary: OwnedBoundary,
	ownership: OwnedExecution,
	session: DatabaseSession,
	scope: CommandScope,
) {
	const positive: Promise<Joined<void>> = boundary.finalize(() => undefined);
	// @ts-expect-error Internal bookkeeping does not accept async restoration callbacks.
	boundary.finalize(async () => {});
	// @ts-expect-error Internal bookkeeping does not accept arbitrary result values.
	boundary.finalize(() => 1);
	// @ts-expect-error No required callback arguments or scope are supplied.
	boundary.finalize((_scope: CommandScope) => undefined);
	// @ts-expect-error Execution-wide ownership does not gain finalize.
	ownership.finalize(() => undefined);
	// @ts-expect-error Public sessions do not gain finalize.
	session.finalize(() => undefined);
	// @ts-expect-error Public scopes do not gain finalize.
	scope.finalize(() => undefined);
	return positive;
}
void installedBookkeepingTypes;
// End M3b2a external strict contracts.

// M3b1 external compiler contracts: existing installed strict tsc compiles this block.
function explicitCompilerTypes(session: DatabaseSession) {
	const table = defineTable<{ id: number; label: string }, 'id'>({
		name: 'packed_compiler',
		primaryKey: 'id',
		columns: ['id', 'label'],
	});
	const positive: { text: string; params: unknown[] } = buildSelectQuery(session.dialect, table, {
		where: { id: 17 },
	});
	// @ts-expect-error Installed compiler no longer accepts a dialect-free call.
	buildSelectQuery(table, { where: { id: 17 } });
	// @ts-expect-error A driver string is not an explicit SqlDialect value.
	buildSelectQuery('pgsql', table);
	// @ts-expect-error Partial descriptors do not satisfy the installed compiler contract.
	Core.buildInsertQuery({ driver: 'pgsql' }, table, { id: 17 });
	return positive;
}
void explicitCompilerTypes;
// End M3b1 external compiler contracts.

// Two named pools need two isolated databases: each test table exists once per pool. The
// consumer creates and drops them itself because it is copied out of the repository.
const adminUrl = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
assert.ok(adminUrl, 'The installed fixture requires a PostgreSQL administrator URL.');
const control = new SQL({ url: adminUrl, database: new URL(adminUrl).pathname.slice(1), max: 1 });
const databases = ['primary', 'secondary'].map((label) => {
	const random = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
	const url = new URL(adminUrl);
	const name = `strata_b2_dbsessions_${process.pid}_${random}_test`;

	url.pathname = `/${name}`;

	return { label, name, url: url.href };
});
const [primary, secondary] = databases;
assert.ok(primary && secondary);
try {
	for (const database of databases) {
		await control.unsafe(`CREATE DATABASE ${database.name} TEMPLATE template0`);
	}
	const declarations = createDatabaseBindings({
		default: 'primary',
		connections: {
			primary: { driver: 'pgsql', url: primary.url, max: 2 },
			secondary: { driver: 'pgsql', url: secondary.url, max: 2 },
		},
	});
	assert.ok(Object.isFrozen(declarations));
	const app = createApplication({ providers: [], services: declarations });
	let stale: DatabaseSession | undefined;
	let staleTx: TransactionSession | undefined;
	const events: string[] = [];
	try {
		await app.start();
		await app.run(async (scope) => {
			const db = scope.resolve(DATABASE_SESSION_TOKEN);
			// M3b2a bounded installed bookkeeping block; saved scopes are not claimed revoked.
			const ownershipPath = await realpath(
				new URL(import.meta.resolve('@getstrata/core/contracts/executionOwnership')),
			);
			assert.ok(
				ownershipPath.startsWith(`${process.cwd()}/node_modules/@getstrata/core/`),
				ownershipPath,
			);
			const bookkeepingOwner = scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN);
			const currentOperations = scope.resolve(CORE_EXECUTION_OPERATIONS_TOKEN);
			let bookkeepingArguments = -1;
			let bookkeepingCurrentAuthority: boolean | undefined;
			const bookkeepingOuter = await bookkeepingOwner.joined(
				async (boundary) =>
					await boundary.finalize((...args: unknown[]) => {
						bookkeepingArguments = args.length;
						try {
							currentOperations.assertActive();
							bookkeepingCurrentAuthority = true;
						} catch {
							bookkeepingCurrentAuthority = false;
						}
						return undefined;
					}),
			);
			assert.equal(bookkeepingArguments, 0);
			assert.equal(bookkeepingCurrentAuthority, false);
			assert.equal(bookkeepingOuter.body.ok, true);
			if (bookkeepingOuter.body.ok) {
				assert.equal(bookkeepingOuter.body.value.invoked, true);
				assert.deepEqual(bookkeepingOuter.body.value.body, { ok: true, value: undefined });
				assert.equal(bookkeepingOuter.body.value.strictFailed, false);
			}
			currentOperations.assertActive();
			// End M3b2a installed bookkeeping block.
			// M3b1 installed compiler runtime proof uses the actual execution session descriptor.
			const compilerPath = await realpath(
				new URL(import.meta.resolve('@getstrata/core/database/query')),
			);
			assert.ok(
				compilerPath.startsWith(`${process.cwd()}/node_modules/@getstrata/core/`),
				compilerPath,
			);
			const compilerTable = defineTable<{ id: number; label: string }, 'id'>({
				name: 'packed_compiler',
				primaryKey: 'id',
				columns: ['id', 'label'],
			});
			assert.deepEqual(buildSelectQuery(db.dialect, compilerTable, { where: { id: 17 } }), {
				text: 'SELECT "packed_compiler"."id", "packed_compiler"."label" FROM "packed_compiler" WHERE "packed_compiler"."id" = $1',
				params: [17],
			});
			assert.deepEqual(
				Core.buildInsertQuery(db.dialect, compilerTable, { id: 17, label: 'packed' }),
				{
					text: 'INSERT INTO "packed_compiler" ("id", "label") VALUES ($1, $2) RETURNING "packed_compiler"."id", "packed_compiler"."label"',
					params: [17, 'packed'],
				},
			);
			// End M3b1 installed compiler runtime proof.
			stale = db;
			const other = db.connection('secondary');
			// The driver's result array carries command metadata; compare the plain rows.
			const execute = async (executor: Pick<DatabaseSession, 'execute'>, text: string) => [
				...(await executor.execute<{ value: number }>({ text, params: [] })),
			];
			await execute(db, 'CREATE TABLE records(value INTEGER PRIMARY KEY)');
			await execute(other, 'CREATE TABLE records(value INTEGER PRIMARY KEY)');
			await execute(other, 'INSERT INTO records VALUES(90)');
			assert.equal(
				await db.transaction(async (tx) => {
					staleTx = tx;
					await execute(tx, 'INSERT INTO records VALUES(1)');
					await tx.transaction(async (child) => {
						await execute(child, 'INSERT INTO records VALUES(2)');
					});
					tx.afterCommit(async () => {
						await db.transaction(async (fresh) => {
							await execute(fresh, 'INSERT INTO records VALUES(3)');
						});
						events.push('released-reentry');
					});
					return 17;
				}),
				17,
			);
			assert.equal(
				await db.transaction(async (tx) => {
					await execute(tx, 'INSERT INTO records VALUES(4)');
					tx.requestRollback();
					return undefined;
				}),
				undefined,
			);
			assert.deepEqual(await execute(db, 'SELECT value FROM records ORDER BY value'), [
				{ value: 1 },
				{ value: 2 },
				{ value: 3 },
			]);
			assert.deepEqual(await execute(other, 'SELECT value FROM records'), [{ value: 90 }]);
			let nativeConstraint: unknown;
			try {
				await execute(db, 'INSERT INTO records VALUES(1)');
				assert.fail('installed duplicate insert must reject');
			} catch (error) {
				nativeConstraint = error;
			}
			assert.ok(nativeConstraint instanceof PersistenceError);
			assert.ok(nativeConstraint instanceof Core.PersistenceError);
			assert.equal(nativeConstraint.code, 'DATABASE_UNIQUE_CONSTRAINT');
			assert.equal('status' in nativeConstraint, false, 'persistence remains transport neutral');
			assert.equal(Object.prototype.propertyIsEnumerable.call(nativeConstraint, 'cause'), false);
			assert.ok(nativeConstraint.cause, 'actual driver rejection is retained as opaque cause');
			const response = errorResponse(nativeConstraint);
			assert.equal(response.status, 409);
			assert.equal(response.headers.get('Cache-Control'), 'no-store');
			assert.deepEqual(await response.json(), {
				error: 'A record with these values already exists.',
			});
			// Cross-entrypoint construction also checks the adapter's canonical instanceof path;
			// neither transaction observations nor arbitrary causes may become HTTP details.
			const opaqueMarker = 'packed-opaque-persistence-payload';
			const enriched = new Core.PersistenceError('DATABASE_UNIQUE_CONSTRAINT', {
				cause: { marker: opaqueMarker, native: nativeConstraint.cause },
				data: 'rolled-back',
				result: { ok: true, value: { marker: opaqueMarker } },
			});
			const enrichedResponse = errorResponse(enriched);
			assert.equal(enrichedResponse.status, 409);
			const serialized = await enrichedResponse.text();
			assert.deepEqual(JSON.parse(serialized), {
				error: 'A record with these values already exists.',
			});
			assert.equal(serialized.includes(opaqueMarker), false);

			assert.ok(Object.isFrozen(db.dialect));
			assert.ok(Object.isFrozen(db.capabilities));
			const closedTx = staleTx;
			assert.ok(closedTx);
			await assert.rejects(
				Promise.resolve().then(() => closedTx.execute({ text: 'SELECT 1', params: [] })),
			);
		});
		const closedSession = stale;
		assert.ok(closedSession);
		await assert.rejects(
			Promise.resolve().then(() => closedSession.execute({ text: 'SELECT 1', params: [] })),
		);
		assert.equal((await app.stop()).successful, true);
	} finally {
		await app.stop();
	}
	assert.deepEqual(events, ['released-reentry']);
} finally {
	for (const database of databases) {
		await control.unsafe(`DROP DATABASE IF EXISTS ${database.name} WITH (FORCE)`);
	}
	await control.close();
}
const pgRuntimeUrl =
	process.env.M3A_PG_RUNTIME_URL ??
	process.env.RLS_TEST_DATABASE_URL ??
	process.env.APP_DATABASE_URL;
let postgresMetrics: { status: 'passed'; acquired: number } | { status: 'omitted-no-runtime-url' } =
	{ status: 'omitted-no-runtime-url' };
if (pgRuntimeUrl) {
	const pg = createApplication({
		providers: [],
		services: createDatabaseBindings({
			default: 'main',
			connections: { main: { driver: 'pgsql', url: pgRuntimeUrl, max: 1 } },
		}),
	});
	const metrics = Core.createTransactionAcquisitionMetrics();
	try {
		await pg.start();
		await pg.run(async (scope) => {
			const db = scope.resolve(DATABASE_SESSION_TOKEN);
			assert.equal(db.capabilities.observableCheckout, true);
			assert.equal(db.capabilities.cancellableCheckout, true);
			const rows = await db.transaction(
				(tx) => tx.execute<{ value: number }>({ text: 'SELECT 1 AS value', params: [] }),
				{ acquisitionMetrics: metrics, acquisitionSignal: new AbortController().signal },
			);
			assert.deepEqual([...rows], [{ value: 1 }]);
		});
		const snapshot = metrics.snapshot();
		assert.equal(snapshot.inflight, 0);
		const acquired = snapshot.outcomes.find((outcome) => outcome.outcome === 'acquired')?.count;
		assert.equal(
			acquired,
			1,
			'core-root metric instance must record checkout inside installed bindings adapter',
		);
		assert.equal(snapshot.outcomes.find((outcome) => outcome.outcome === 'failed')?.count, 0);
		assert.equal(snapshot.outcomes.find((outcome) => outcome.outcome === 'aborted')?.count, 0);
		postgresMetrics = { status: 'passed', acquired };
	} finally {
		await pg.stop();
	}
}

console.log(
	JSON.stringify({
		canonicalToken: true,
		canonicalPersistenceError: true,
		neutralConstraintHttpMapping: true,
		internalTokensHidden: true,
		namedIsolation: true,
		transaction: true,
		staleAuthorityRejected: true,
		postgresMetrics,
		paths,
	}),
);
