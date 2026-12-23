import {
	classifyPostgresFailure,
	isPostgresError,
	MigrationRollbackError,
} from '@getstrata/core/database/errors';

import { MIGRATION_LOCK_KEY, withMigrationLock } from './advisoryLock';
import type { Migration, MigrationDatabase } from './types';

/** History admission failed before any individual migration ran. */
export class MigrationHistoryError extends Error {}

/** An applied migration's file no longer matches what ran. */
class MigrationChecksumError extends MigrationHistoryError {}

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
		result = await work(transaction);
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
			result = await withMigrationLock(selected, () => work(selected));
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
		throw migrationFailure(name, direction, cause);
	}
}

function migrationFailure(
	name: string,
	direction: 'up' | 'down',
	cause: unknown,
	note = '',
): Error {
	if (cause instanceof MigrationHistoryError) {
		return cause;
	}

	// SQL text, parameters and row details stay in the original cause, outside the message.
	const advice =
		cause instanceof MigrationRollbackError ? ` ${cause.message}` : postgresFailureReason(cause);

	return new Error(`Migration ${name} failed during ${direction}.${advice}${note}`, { cause });
}

/**
 * Transactional migrations run in one transaction: every step commits, or none does. A
 * rollback guard that refuses late in a batch then leaves the earlier steps in place.
 */
async function executeMigrationBatch<T>(
	db: MigrationDatabase,
	migrations: readonly Migration[],
	direction: 'up' | 'down',
	work: (selected: MigrationDatabase, migration: Migration) => Promise<T>,
): Promise<T[]> {
	if (migrations.some((migration) => migration.transactional === false)) {
		throw new TypeError('A migration batch runs only transactional migrations.');
	}

	let current = migrations[0];

	try {
		return await withMigrationTransaction(db, async (selected) => {
			const results: T[] = [];

			for (const migration of migrations) {
				current = migration;
				results.push(await work(selected, migration));
			}

			return results;
		});
	} catch (cause) {
		throw migrationFailure(
			current?.name ?? 'batch',
			direction,
			cause,
			migrations.length > 1
				? ` None of the ${migrations.length} migrations in this transaction was ${direction === 'down' ? 'rolled back' : 'applied'}.`
				: '',
		);
	}
}

export {
	executeMigration,
	executeMigrationBatch,
	MigrationChecksumError,
	withMigrationTransaction,
};
