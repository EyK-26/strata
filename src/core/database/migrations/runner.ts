import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { isProductionEnv } from '../../runtime/appEnv.ts';
import { dialectFor } from '../sqlDialects.ts';

import { executeMigration, executeMigrationBatch, withMigrationTransaction } from './execution.ts';
import type { Migration, MigrationDatabase, MigrationStatus } from './types.ts';

type AppliedMigrationRow = {
	name: string;
	batch: number | string;
};

const MIGRATIONS_TABLE = 'framework_migrations';

/** Validate the complete set before callbacks, locks or database effects. */
function validateMigrations(
	migrations: unknown,
	sources?: readonly string[],
): asserts migrations is Migration[] {
	if (!Array.isArray(migrations)) {
		throw new Error('Migrations must be an array of definitions.');
	}

	const names = new Map<string, string>();

	for (const [index, migration] of migrations.entries()) {
		const source = sources?.[index] ?? `migration at index ${index}`;

		if (
			!migration ||
			typeof migration !== 'object' ||
			Array.isArray(migration) ||
			typeof migration.name !== 'string' ||
			migration.name.trim().length === 0 ||
			typeof migration.up !== 'function' ||
			typeof migration.down !== 'function' ||
			(migration.transactional !== undefined && typeof migration.transactional !== 'boolean')
		) {
			throw new Error(
				`Invalid ${source}: expected a migration with a non-empty string name, up/down functions and an optional boolean transactional flag.`,
			);
		}

		const previous = names.get(migration.name);

		if (previous !== undefined) {
			throw new Error(`Duplicate migration name "${migration.name}" in ${previous} and ${source}.`);
		}

		names.set(migration.name, source);
	}
}

function requireMigrationDefinitions(
	applied: AppliedMigrationRow[],
	migrations: Migration[],
	operation: string,
): void {
	const names = new Set(migrations.map(({ name }) => name));

	const missing = applied.filter(({ name }) => !names.has(name)).map(({ name }) => name);

	if (missing.length > 0) {
		throw new Error(
			`Cannot ${operation}: missing applied migration definitions: ${missing.join(', ')}. Restore the migration files before retrying; history has not been removed.`,
		);
	}
}

function migrationsRunOnColumn(): string {
	return `TIMESTAMPTZ NOT NULL DEFAULT ${dialectFor('pgsql').nowExpression()}`;
}

async function ensureMigrationsTable(db: MigrationDatabase): Promise<void> {
	await db.unsafe(`
    CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
      name TEXT PRIMARY KEY,
      batch INTEGER NOT NULL,
      run_on ${migrationsRunOnColumn()}
    )
  `);
}

async function recordAppliedMigration(
	db: MigrationDatabase,
	name: string,
	batch: number,
): Promise<boolean> {
	const dialect = dialectFor('pgsql');

	const inserted = await db.unsafe<{ name: string }>(
		`INSERT INTO ${MIGRATIONS_TABLE} (name, batch) VALUES (${dialect.placeholder(1)}, ${dialect.placeholder(2)})${dialect.upsertSuffix(['name'], [])}${dialect.returningClause('name')}`,
		[name, batch],
	);

	return inserted.length > 0;
}

async function getAppliedMigrations(db: MigrationDatabase): Promise<AppliedMigrationRow[]> {
	await ensureMigrationsTable(db);

	return readAppliedMigrations(db);
}

/** Inspection requires existing history; only explicit migration operations initialize it. */
async function readAppliedMigrations(db: MigrationDatabase): Promise<AppliedMigrationRow[]> {
	return db.unsafe<AppliedMigrationRow>(`
    SELECT name, batch
    FROM ${MIGRATIONS_TABLE}
    ORDER BY batch ASC, name ASC
  `);
}

async function loadMigrationsFromDirectory(directory: string): Promise<Migration[]> {
	const entries = await readdir(directory);

	const migrationFiles = entries
		.filter(
			(entry) =>
				(entry.endsWith('.ts') || entry.endsWith('.js')) &&
				!entry.endsWith('.d.ts') &&
				!['types', 'index', 'runner', 'advisoryLock', 'migrationDatabase', 'execution'].some(
					(name) => entry === `${name}.ts` || entry === `${name}.js`,
				),
		)
		.sort();

	const loadedMigrations = await Promise.all(
		migrationFiles.map(async (fileName) => {
			const moduleUrl = pathToFileURL(join(directory, fileName)).href;

			// A module namespace is an object; its default export is validated below.
			try {
				const module: { default?: unknown } = await import(moduleUrl);

				return module.default;
			} catch (cause) {
				throw new Error(`Migration ${fileName} failed to load.`, { cause });
			}
		}),
	);

	validateMigrations(
		loadedMigrations,
		migrationFiles.map((file) => join(directory, file)),
	);

	return loadedMigrations;
}

async function getMigrationStatus(
	db: MigrationDatabase,
	migrations: Migration[],
): Promise<MigrationStatus[]> {
	validateMigrations(migrations);
	const applied = await readAppliedMigrations(db);

	const appliedByName = new Map(applied.map(({ name, batch }) => [name, Number(batch)]));

	const known = new Set(migrations.map(({ name }) => name));

	return [
		...migrations.map(({ name }): MigrationStatus => ({
			name,
			status: appliedByName.has(name) ? 'up' : 'pending',
			batch: appliedByName.get(name) ?? null,
		})),
		...applied
			.filter(({ name }) => !known.has(name))
			.map(({ name, batch }): MigrationStatus => ({
				name,
				status: 'missing',
				batch: Number(batch),
			})),
	];
}

async function runPendingMigrations(
	db: MigrationDatabase,
	migrations: Migration[],
	options: { onMigration?: (name: string) => void } = {},
): Promise<number> {
	validateMigrations(migrations);
	let batch: number | undefined;

	let count = 0;

	const observedNames = new Set<string>();

	if (migrations.length === 0) {
		await withMigrationTransaction(db, ensureMigrationsTable);
	}

	for (const migration of migrations) {
		const name = migration.name;

		const applied = await executeMigration(db, migration, 'up', async (selected) => {
			await ensureMigrationsTable(selected);
			const history = await readAppliedMigrations(selected);

			const appliedNames = new Set(history.map((row) => row.name));

			if ([...observedNames].some((previous) => !appliedNames.has(previous))) {
				throw new Error('Applied migration history changed during migrate. Retry the command.');
			}

			// The lock precedes this read: another runner may have completed the same migration.
			if (appliedNames.has(name)) {
				return false;
			}

			const latestBatch = history.reduce(
				(currentMax, row) => Math.max(currentMax, Number(row.batch)),
				0,
			);

			// An interleaving runner's newer batch must precede every later migration.
			if (batch === undefined || latestBatch > batch) {
				batch = latestBatch + 1;
			}

			options.onMigration?.(name);
			await migration.up(selected);

			if (!(await recordAppliedMigration(selected, name, batch))) {
				throw new Error(`Migration ${name} was applied but not recorded.`);
			}

			return true;
		});

		observedNames.add(name);

		if (applied) {
			count++;
		}
	}

	return count;
}

async function migrateDatabase(
	db: MigrationDatabase,
	migrations: Migration[],
	options: { advisoryLock?: boolean; onMigration?: (name: string) => void } = {},
): Promise<number> {
	// Every migration owns its lock; the former opt-in cannot disable writer exclusion.
	return runPendingMigrations(db, migrations, options);
}

/** Refuse newly applied/reapplied work before dropping a dependency selected by an older plan. */
function assertUnchangedHistory(
	current: AppliedMigrationRow[],
	expected: ReadonlyMap<string, number>,
): void {
	if (current.some((row) => expected.get(row.name) !== Number(row.batch))) {
		throw new Error('Applied migration history changed during rollback. Retry the command.');
	}
}

async function rollbackSelected(
	db: MigrationDatabase,
	migrations: Migration[],
	applied: AppliedMigrationRow[],
	selectedNames: ReadonlySet<string>,
	options: {
		onMigration?: (name: string) => void;
		onRolledBack?: (name: string) => void;
		destructive?: boolean;
	},
): Promise<number> {
	const expected = new Map(applied.map((row) => [row.name, Number(row.batch)]));

	const rollBack = async (selected: MigrationDatabase, migration: Migration): Promise<boolean> => {
		const name = migration.name;

		const current = await readAppliedMigrations(selected);

		assertUnchangedHistory(current, expected);

		if (!current.some((row) => row.name === name)) {
			return false;
		}

		options.onMigration?.(name);

		if (options.destructive) {
			await migration.down(selected, { operation: 'fresh' });
		} else {
			await migration.down(selected);
		}

		await selected.unsafe(`DELETE FROM ${MIGRATIONS_TABLE} WHERE name = $1`, [name]);

		return true;
	};

	// Consecutive transactional downs share one transaction, so a rollback guard that refuses
	// late in the batch undoes nothing. A nontransactional migration runs on its own.
	const segments: Migration[][] = [];

	for (const migration of [...migrations].reverse()) {
		if (!selectedNames.has(migration.name)) {
			continue;
		}

		const last = segments.at(-1);

		if (last && migration.transactional !== false && last[0]?.transactional !== false) {
			last.push(migration);
		} else {
			segments.push([migration]);
		}
	}

	let count = 0;

	for (const segment of segments) {
		const [first] = segment;

		const removed =
			first?.transactional === false
				? [await executeMigration(db, first, 'down', (selected) => rollBack(selected, first))]
				: await executeMigrationBatch(db, segment, 'down', rollBack);

		// History is re-read inside the next segment's transaction; this one has committed.
		segment.forEach((migration, index) => {
			expected.delete(migration.name);

			if (removed[index]) {
				count++;
				options.onRolledBack?.(migration.name);
			}
		});
	}

	return count;
}

async function rollbackDatabase(
	db: MigrationDatabase,
	migrations: Migration[],
	options: {
		onMigration?: (name: string) => void;
		/** Runs after the down step and its history deletion have completed. */
		onRolledBack?: (name: string) => void;
	} = {},
): Promise<number> {
	validateMigrations(migrations);
	const applied = await withMigrationTransaction(db, getAppliedMigrations);

	if (applied.length === 0) {
		return 0;
	}

	const lastBatch = applied.reduce(
		(currentMax, { batch }) => Math.max(currentMax, Number(batch)),
		0,
	);

	const latest = applied.filter(({ batch }) => Number(batch) === lastBatch);

	requireMigrationDefinitions(latest, migrations, 'roll back latest batch');

	return rollbackSelected(
		db,
		migrations,
		applied,
		new Set(latest.map(({ name }) => name)),
		options,
	);
}

async function freshDatabase(
	db: MigrationDatabase,
	migrations: Migration[],
	options: {
		advisoryLock?: boolean;
		onMigration?: (name: string) => void;
		destructive?: boolean;
		environment?: Readonly<Record<string, string | undefined>>;
	} = {},
): Promise<void> {
	if (options.destructive && isProductionEnv(options.environment ?? process.env)) {
		throw new Error(
			'Destructive migration reset is only available in development/test environments.',
		);
	}

	validateMigrations(migrations);
	const applied = await withMigrationTransaction(db, getAppliedMigrations);

	requireMigrationDefinitions(applied, migrations, 'reset database');
	await rollbackSelected(
		db,
		migrations,
		applied,
		new Set(applied.map(({ name }) => name)),
		options,
	);
	await runPendingMigrations(db, migrations, options);
}

export { withMigrationLock } from './advisoryLock.ts';
export { defineMigration, type MigrationDeclaration } from './declaration';
export { guardMigrationRollback, type MigrationRollbackGuard } from './rollbackGuard.ts';
export {
	ensureMigrationsTable,
	freshDatabase,
	getAppliedMigrations,
	getMigrationStatus,
	loadMigrationsFromDirectory,
	migrateDatabase,
	rollbackDatabase,
	runPendingMigrations,
};
