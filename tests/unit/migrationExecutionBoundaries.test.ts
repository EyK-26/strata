import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defineMigration } from '#core/database/migrations/declaration';
import {
	loadMigrationsFromDirectory,
	runPendingMigrations,
} from '#core/database/migrations/runner';
import type { MigrationDatabase } from '#core/database/migrations/types';

test('migration import errors identify the file while preserving the original private cause', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'migration-import-'));

	try {
		await Bun.write(
			join(directory, '001_broken.ts'),
			'throw new Error("private connection detail"); export default {};',
		);
		const error = await loadMigrationsFromDirectory(directory).catch((failure: unknown) => failure);

		expect(error).toBeInstanceOf(Error);

		if (!(error instanceof Error)) {
			throw new Error('Expected migration import failure.');
		}

		expect(error.message).toBe('Migration 001_broken.ts failed to load.');
		expect(error.cause).toMatchObject({ message: 'private connection detail' });
		expect(error.message).not.toContain('private connection detail');
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('a migrations directory that cannot be read is an error, not an empty one', async () => {
	await expect(loadMigrationsFromDirectory(import.meta.path)).rejects.toMatchObject({
		code: 'ENOTDIR',
	});
});

test('migration execution never emulates a transaction on an unpinned unsafe-only adapter', async () => {
	let statements = 0;

	let callbacks = 0;

	const db: MigrationDatabase = {
		async unsafe() {
			statements++;

			return [];
		},
	};

	await expect(
		runPendingMigrations(db, [
			{
				name: 'needs_native_transaction',
				async up() {
					callbacks++;
				},
				async down() {},
			},
		]),
	).rejects.toMatchObject({
		message: 'Migration needs_native_transaction failed during up.',
		cause: {
			message: 'Migration execution requires a PostgreSQL transaction-capable connection.',
		},
	});
	expect(statements).toBe(0);
	expect(callbacks).toBe(0);
});

test('nontransactional work requires a reservation and preserves single failures', async () => {
	const cause = new Error('Migration body failed.');

	const migration = defineMigration({
		name: 'standalone',
		transactional: false,
		up() {
			throw cause;
		},
		down() {},
	});

	const adapter: MigrationDatabase = {
		async unsafe() {
			return [];
		},
	};

	await expect(runPendingMigrations(adapter, [migration])).rejects.toMatchObject({
		cause: { message: expect.stringContaining('reserve()') },
	});

	let releases = 0;

	adapter.reserve = async () => ({
		...adapter,
		release() {
			releases++;
		},
	});

	await expect(runPendingMigrations(adapter, [migration])).rejects.toMatchObject({ cause });
	expect(releases).toBe(1);
});

test('nontransactional work preserves callback, unlock and connection release failures', async () => {
	const body = Symbol('body');

	const unlock = Symbol('unlock');

	const release = Symbol('release');

	let releases = 0;

	const db: MigrationDatabase = {
		async unsafe() {
			throw new Error('A pooled command must not bypass the reserved connection.');
		},
		async reserve() {
			return {
				async unsafe<T>(query: string): Promise<T[]> {
					if (query.includes('pg_advisory_unlock')) {
						throw unlock;
					}

					return [];
				},
				release() {
					releases++;
					throw release;
				},
			};
		},
	};

	const migration = defineMigration({
		name: 'release_failures',
		transactional: false,
		up() {
			throw body;
		},
		down() {},
	});

	const error = await runPendingMigrations(db, [migration]).catch((failure: unknown) => failure);

	expect(error).toBeInstanceOf(Error);

	if (!(error instanceof Error) || !(error.cause instanceof AggregateError)) {
		throw new Error('Expected named migration cleanup aggregate.');
	}

	expect(error.message).toBe('Migration release_failures failed during up.');
	expect(error.cause.errors[1]).toBe(release);
	expect(error.cause.errors[0]).toBeInstanceOf(AggregateError);
	expect(error.cause.errors[0].errors).toEqual([body, unlock]);
	expect(releases).toBe(1);
});

test('a failed migration names the PostgreSQL SQLSTATE and server message, never SQL or row detail', async () => {
	const { executeMigration } = await import('#core/database/migrations/execution');

	const { mapDatabaseError } = await import('#core/database/errors');

	const native = Object.assign(
		new Error('column "a_very_long_name" appears twice\n  in unique constraint'),
		{
			code: 'ERR_POSTGRES_SERVER_ERROR',
			errno: '42701',
			detail: 'Key (email)=(private@example.test) already exists.',
			query: 'CREATE TABLE private_sql ()',
		},
	);

	const db: MigrationDatabase = {
		async unsafe() {
			return [];
		},
		async begin(work) {
			return work(db);
		},
	};

	const migration = { name: '001_long', async up() {}, async down() {} };

	const failure = (cause: unknown) =>
		executeMigration(db, migration, 'up', async () => {
			throw cause;
		}).catch((error: unknown) => (error instanceof Error ? error.message : 'not an Error'));

	const reason =
		'Migration 001_long failed during up. PostgreSQL 42701: column "a_very_long_name" appears twice in unique constraint';

	expect(await failure(native)).toBe(reason);
	expect(await failure(mapDatabaseError(native))).toBe(reason);
	expect(await failure(new AggregateError([native, new Error('release')], 'both'))).toBe(reason);
	expect(await failure(new Error('private application detail', { cause: native }))).toBe(reason);
	expect(
		await failure(
			Object.assign(new Error(''), { code: 'ERR_POSTGRES_SERVER_ERROR', errno: '42P07' }),
		),
	).toBe('Migration 001_long failed during up. PostgreSQL 42P07');
	expect(
		await failure(Object.assign(new Error('x'.repeat(400)), { code: 'ERR_POSTGRES_SERVER_ERROR' })),
	).toBe(`Migration 001_long failed during up. PostgreSQL: ${'x'.repeat(300)}`);
	expect(await failure(Object.assign(new Error(''), { code: 'ERR_POSTGRES_SERVER_ERROR' }))).toBe(
		'Migration 001_long failed during up.',
	);
	expect(await failure(new Error('private application detail'))).toBe(
		'Migration 001_long failed during up.',
	);
	expect(await failure('private string')).toBe('Migration 001_long failed during up.');
});

test('a migration batch refuses a nontransactional migration before opening a transaction', async () => {
	const { executeMigrationBatch } = await import('#core/database/migrations/execution');

	let began = 0;

	const db: MigrationDatabase = {
		async unsafe() {
			return [];
		},
		async begin(work) {
			began++;

			return work(db);
		},
	};

	await expect(
		executeMigrationBatch(
			db,
			[
				{ name: '001_a', async up() {}, async down() {} },
				{ name: '002_b', transactional: false, async up() {}, async down() {} },
			],
			'down',
			async () => true,
		),
	).rejects.toThrow('A migration batch runs only transactional migrations.');
	expect(began).toBe(0);
	expect(
		await executeMigrationBatch(
			db,
			[{ name: '001_a', async up() {}, async down() {} }],
			'up',
			async (_, migration) => migration.name,
		),
	).toEqual(['001_a']);
});
