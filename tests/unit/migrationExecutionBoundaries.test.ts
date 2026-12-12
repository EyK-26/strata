import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defineMigration } from '@getstrata/core/database/migrations/declaration';
import {
	loadMigrationsFromDirectory,
	migrateDatabase,
} from '@getstrata/core/database/migrations/runner';
import type { MigrationDatabase } from '@getstrata/core/database/migrations/types';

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
		migrateDatabase(db, [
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

	await expect(migrateDatabase(adapter, [migration])).rejects.toMatchObject({
		cause: { message: expect.stringContaining('reserve()') },
	});

	let releases = 0;

	adapter.reserve = async () => ({
		...adapter,
		release() {
			releases++;
		},
	});

	await expect(migrateDatabase(adapter, [migration])).rejects.toMatchObject({ cause });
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

	const error = await migrateDatabase(db, [migration]).catch((failure: unknown) => failure);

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
