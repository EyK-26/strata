import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { isProductionEnv } from '../../runtime/appEnv.ts';
import { assertPostgresApplicationDatabase } from '../../tenant/postgresAppRole.ts';
import { postgresDialect } from '../sqlDialects.ts';

import { withMigrationLock } from './advisoryLock.ts';
import { executeMigration, executeMigrationBatch, withMigrationTransaction } from './execution.ts';
import type { Migration, MigrationDatabase, MigrationStatus } from './types.ts';

type AppliedMigrationRow = {
	name: string;
	batch: number | string;
	checksum?: string | null;
};

const MIGRATIONS_TABLE = 'framework_migrations';

type MigrationApplyOptions = {
	onMigration?: (name: string) => void;
	validate?: (database: MigrationDatabase) => Promise<void>;
};

function hasChanged(migration: Migration, row: AppliedMigrationRow): boolean {
	return migration.checksum !== undefined && migration.checksum !== row.checksum;
}

function verifyUnchangedMigration(migration: Migration, row: AppliedMigrationRow): void {
	if (hasChanged(migration, row)) {
		throw new Error(
			`Applied migration ${migration.name} has changed. Restore the original file and add a new migration.`,
		);
	}
}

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
	return `TIMESTAMPTZ NOT NULL DEFAULT ${postgresDialect.nowExpression()}`;
}

async function ensureMigrationsTable(db: MigrationDatabase): Promise<void> {
	await db.unsafe(`
    CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
      name TEXT PRIMARY KEY,
      batch INTEGER NOT NULL,
      checksum TEXT,
      run_on ${migrationsRunOnColumn()}
    )
  `);
}

async function recordAppliedMigration(
	db: MigrationDatabase,
	migration: Migration,
	batch: number,
): Promise<boolean> {
	const dialect = postgresDialect;

	const inserted = await db.unsafe<{ name: string }>(
		`INSERT INTO ${MIGRATIONS_TABLE} (name, batch, checksum) VALUES (${dialect.placeholder(1)}, ${dialect.placeholder(2)}, ${dialect.placeholder(3)})${dialect.upsertSuffix(['name'], [])}${dialect.returningClause('name')}`,
		[migration.name, batch, migration.checksum ?? null],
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
    SELECT name, batch, checksum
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

	const files = migrationFiles.map((file) => join(directory, file));

	const loaded = await Promise.all(
		files.map(async (file) => {
			try {
				const checksum = createHash('sha256')
					.update(await readFile(file))
					.digest('hex');

				const moduleUrl = pathToFileURL(file);

				moduleUrl.searchParams.set('checksum', checksum);

				const module: { default?: unknown } = await import(moduleUrl.href);

				return { definition: module.default, checksum };
			} catch (cause) {
				throw new Error(`Migration ${basename(file)} failed to load.`, { cause });
			}
		}),
	);

	const definitions = loaded.map(({ definition }) => definition);

	validateMigrations(definitions, files);

	return definitions.map((migration, index) => {
		const file = files[index] ?? '';

		if (migration.name !== basename(file, extname(file))) {
			throw new Error(
				`Migration ${file} must export a name matching its filename (without extension).`,
			);
		}

		return Object.freeze({ ...migration, checksum: loaded[index]?.checksum });
	});
}

async function getMigrationStatus(
	db: MigrationDatabase,
	migrations: Migration[],
): Promise<MigrationStatus[]> {
	validateMigrations(migrations);
	const applied = await readAppliedMigrations(db);

	const appliedByName = new Map(applied.map((row) => [row.name, row]));

	const known = new Set(migrations.map(({ name }) => name));

	return [
		...migrations.map((migration): MigrationStatus => {
			const row = appliedByName.get(migration.name);

			return {
				name: migration.name,
				status: row ? (hasChanged(migration, row) ? 'changed' : 'up') : 'pending',
				batch: row ? Number(row.batch) : null,
			};
		}),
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
	options: MigrationApplyOptions = {},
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

			const appliedNames = new Map(history.map((row) => [row.name, row]));

			if ([...observedNames].some((previous) => !appliedNames.has(previous))) {
				throw new Error('Applied migration history changed during migrate. Retry the command.');
			}

			// The lock precedes this read: another runner may have completed the same migration.
			const alreadyApplied = appliedNames.get(name);

			if (alreadyApplied) {
				verifyUnchangedMigration(migration, alreadyApplied);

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
			await options.validate?.(selected);

			if (!(await recordAppliedMigration(selected, migration, batch))) {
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
	options: MigrationApplyOptions & { advisoryLock?: boolean } = {},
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
	},
): Promise<number> {
	const expected = new Map(applied.map((row) => [row.name, Number(row.batch)]));

	const rollBack = async (selected: MigrationDatabase, migration: Migration): Promise<boolean> => {
		const name = migration.name;

		const current = await readAppliedMigrations(selected);

		assertUnchangedHistory(current, expected);

		const row = current.find((row) => row.name === name);

		if (!row) {
			return false;
		}

		verifyUnchangedMigration(migration, row);
		options.onMigration?.(name);

		await migration.down(selected);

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
		/** Roll back this many migration definitions, starting with the latest applied. */
		step?: number;
	} = {},
): Promise<number> {
	validateMigrations(migrations);

	if (options.step !== undefined && (!Number.isSafeInteger(options.step) || options.step < 1)) {
		throw new RangeError('Rollback step must be a positive integer.');
	}

	const applied = await withMigrationTransaction(db, getAppliedMigrations);

	if (applied.length === 0) {
		return 0;
	}

	const lastBatch = applied.reduce(
		(currentMax, { batch }) => Math.max(currentMax, Number(batch)),
		0,
	);

	const latest =
		options.step === undefined
			? applied.filter(({ batch }) => Number(batch) === lastBatch)
			: applied.slice(-options.step);

	requireMigrationDefinitions(latest, migrations, 'roll back latest batch');

	return rollbackSelected(
		db,
		migrations,
		applied,
		new Set(latest.map(({ name }) => name)),
		options,
	);
}

/** Drop and recreate only the application's schema, under the schema-command lock. */
async function resetApplicationSchema(db: MigrationDatabase): Promise<void> {
	const [database] = await db.unsafe<{ name: string }>('SELECT current_database() AS name');

	if (!database?.name) {
		throw new Error('Could not verify the PostgreSQL database before resetting its schema.');
	}

	assertPostgresApplicationDatabase(database.name);
	await db.unsafe('DROP SCHEMA IF EXISTS public CASCADE');
	await db.unsafe('CREATE SCHEMA public AUTHORIZATION pg_database_owner');
}

async function freshDatabase(
	db: MigrationDatabase,
	migrations: Migration[],
	options: MigrationApplyOptions & {
		advisoryLock?: boolean;
		environment?: Readonly<Record<string, string | undefined>>;
	} = {},
): Promise<void> {
	if (isProductionEnv(options.environment ?? process.env)) {
		throw new Error(
			'Destructive migration reset is only available in development/test environments.',
		);
	}

	validateMigrations(migrations);

	if (migrations.every((migration) => migration.transactional !== false)) {
		await withMigrationTransaction(db, async (transaction) => {
			await resetApplicationSchema(transaction);
			await ensureMigrationsTable(transaction);

			for (const migration of migrations) {
				options.onMigration?.(migration.name);
				await migration.up(transaction);
				await options.validate?.(transaction);

				if (!(await recordAppliedMigration(transaction, migration, 1))) {
					throw new Error(`Migration ${migration.name} was applied but not recorded.`);
				}
			}
		});

		return;
	}

	if (!db.reserve) {
		throw new TypeError('Reset with nontransactional migrations requires reserve().');
	}

	const selected = await db.reserve({});

	try {
		await withMigrationLock(selected, async () => {
			await withMigrationTransaction(selected, resetApplicationSchema);
			await runPendingMigrations(
				{
					begin: selected.begin?.bind(selected),
					unsafe: selected.unsafe.bind(selected),
					reserve: async () => ({
						begin: selected.begin?.bind(selected),
						unsafe: selected.unsafe.bind(selected),
						release() {},
					}),
				},
				migrations,
				options,
			);
		});
	} finally {
		await selected.release();
	}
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
