import {
	classifyPostgresFailure,
	isPostgresError,
	MigrationRollbackError,
} from '@getstrata/core/database/errors';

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

/**
 * The PostgreSQL server's own report of why a migration failed: its SQLSTATE and message,
 * never the SQL text, parameters or row detail. Searched along the cause chain.
 */
function postgresFailureReason(error: unknown): string {
	let current = error;

	for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
		if (isPostgresError(current)) {
			const sqlState = classifyPostgresFailure(current)?.sqlState;

			const message = Object.getOwnPropertyDescriptor(current, 'message')?.value;

			const text =
				typeof message === 'string' ? message.replace(/\s+/g, ' ').trim().slice(0, 300) : '';

			return sqlState || text
				? ` PostgreSQL${sqlState ? ` ${sqlState}` : ''}${text ? `: ${text}` : ''}`
				: '';
		}

		current =
			current instanceof AggregateError
				? Object.getOwnPropertyDescriptor(current, 'errors')?.value?.[0]
				: Object.getOwnPropertyDescriptor(current, 'cause')?.value;
	}

	return '';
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
		// SQL text, parameters and row details stay in the original cause, outside the message.
		const advice =
			cause instanceof MigrationRollbackError ? ` ${cause.message}` : postgresFailureReason(cause);

		throw new Error(`Migration ${name} failed during ${direction}.${advice}`, { cause });
	}
}

export { executeMigration, withMigrationTransaction };
