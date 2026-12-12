import { MigrationRollbackError } from '@getstrata/core/database/errors';

import { runWithSqlDialect } from '../dialect';

import { MIGRATION_LOCK_KEY, withMigrationLock } from './advisoryLock';
import type { Migration, MigrationDatabase } from './types';

/** Native begin pins every statement, including the lock and history, to the same connection. */
async function withMigrationTransaction<T>(
	db: MigrationDatabase,
	work: (transaction: MigrationDatabase) => Promise<T>,
): Promise<T> {
	if (!db.begin) {
		throw new TypeError(
			'Migration execution requires a PostgreSQL transaction-capable connection.',
		);
	}

	let result!: T;

	await db.begin(async (transaction) => {
		await transaction.unsafe('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
		result = await runWithSqlDialect('pgsql', () => work(transaction));
	});

	return result;
}

async function executeMigration<T>(
	db: MigrationDatabase,
	migration: Migration,
	direction: 'up' | 'down',
	work: (selected: MigrationDatabase) => Promise<T>,
): Promise<T> {
	const name = migration.name;

	try {
		if (migration.transactional !== false) {
			return await withMigrationTransaction(db, work);
		}

		if (!db.reserve) {
			throw new TypeError(
				'Nontransactional migrations require a standalone PostgreSQL connection with reserve().',
			);
		}

		const selected = await db.reserve({});

		const errors: unknown[] = [];

		let result!: T;

		try {
			result = await withMigrationLock(selected, () =>
				runWithSqlDialect('pgsql', () => work(selected)),
			);
		} catch (error) {
			errors.push(error);
		}
		try {
			await selected.release();
		} catch (error) {
			errors.push(error);
		}

		if (errors.length === 1) {
			throw errors[0];
		}

		if (errors.length > 1) {
			throw new AggregateError(errors, 'Migration work and connection release failed.');
		}

		return result;
	} catch (cause) {
		// SQL text and native error details stay in the original cause, outside the safe message.
		const advice = cause instanceof MigrationRollbackError ? ` ${cause.message}` : '';

		throw new Error(`Migration ${name} failed during ${direction}.${advice}`, { cause });
	}
}

export { executeMigration, withMigrationTransaction };
