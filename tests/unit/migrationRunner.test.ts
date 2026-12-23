import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	ensureMigrationsTable,
	freshDatabase,
	getAppliedMigrations,
	getMigrationStatus,
	guardMigrationRollback,
	loadMigrationsFromDirectory,
	migrateDatabase,
	rollbackDatabase,
	runPendingMigrations,
} from '@getstrata/core/database/migrations/runner';
import type { Migration, MigrationDatabase } from '@getstrata/core/database/migrations/types';

function createMemoryDb() {
	const applied: { name: string; batch: number; checksum?: string }[] = [];

	const tables = new Set<string>();

	const db: MigrationDatabase & Required<Pick<MigrationDatabase, 'begin'>> = {
		async begin(work) {
			const before = applied.map((row) => ({ ...row }));

			const beforeTables = new Set(tables);

			try {
				await work(db);
			} catch (error) {
				applied.splice(0, applied.length, ...before);
				tables.clear();
				for (const table of beforeTables) {
					tables.add(table);
				}

				throw error;
			}
		},
		async unsafe<T = unknown>(query: string, params: readonly unknown[] = []): Promise<T[]> {
			if (query === 'SELECT current_database() AS name') {
				return [{ name: 'migration_fixture' }] as unknown as T[];
			}

			if (query === 'DROP SCHEMA IF EXISTS public CASCADE') {
				applied.length = 0;
				tables.clear();

				return [];
			}

			if (query.includes('CREATE TABLE IF NOT EXISTS framework_migrations')) {
				return [];
			}

			if (query.includes('SELECT name, batch')) {
				return applied.map((row) => ({ ...row })) as unknown as T[];
			}

			if (query.startsWith('INSERT INTO framework_migrations')) {
				const name = String(params[0]);

				if (applied.some((row) => row.name === name)) {
					return [] as unknown as T[];
				}

				applied.push({
					name,
					batch: Number(params[1]),
					...(typeof params[2] === 'string' ? { checksum: params[2] } : {}),
				});

				return [{ name }] as unknown as T[];
			}

			if (query.includes('SELECT batch FROM framework_migrations WHERE name')) {
				const name = String(params[0]);

				return applied
					.filter((row) => row.name === name)
					.map(({ batch }) => ({ batch })) as unknown as T[];
			}

			if (query.startsWith('DELETE FROM framework_migrations WHERE name')) {
				const name = String(params[0]);

				const index = applied.findIndex((row) => row.name === name);

				if (index >= 0) {
					applied.splice(index, 1);
				}

				return [];
			}

			if (query.includes('DELETE FROM framework_migrations')) {
				applied.length = 0;

				return [];
			}

			if (query.includes('CREATE TABLE IF NOT EXISTS widgets')) {
				tables.add('widgets');

				return [];
			}

			if (query.includes('DROP TABLE IF EXISTS widgets')) {
				tables.delete('widgets');

				return [];
			}

			return [];
		},
	};

	return { db, applied, tables };
}

const migrations: [Migration, Migration] = [
	{
		name: '0001_create_widgets',
		async up(db) {
			await db.unsafe('CREATE TABLE IF NOT EXISTS widgets (id INT)');
		},
		async down(db) {
			await db.unsafe('DROP TABLE IF EXISTS widgets');
		},
	},
	{
		name: '0002_add_widget_color',
		async up(db) {
			await db.unsafe('ALTER TABLE widgets ADD COLUMN color TEXT');
		},
		async down(db) {
			await db.unsafe('ALTER TABLE widgets DROP COLUMN color');
		},
	},
];

describe('migration runner', () => {
	test('migrateDatabase applies pending migrations in order', async () => {
		const { db, applied, tables } = createMemoryDb();

		const names: string[] = [];

		const count = await migrateDatabase(db, migrations, {
			onMigration: (name) => names.push(name),
		});

		expect(count).toBe(2);
		expect(applied).toHaveLength(2);
		expect(tables.has('widgets')).toBe(true);
		expect(names).toEqual(['0001_create_widgets', '0002_add_widget_color']);
	});

	test('migrateDatabase returns zero when nothing is pending', async () => {
		const { db } = createMemoryDb();

		await migrateDatabase(db, migrations);
		expect(await migrateDatabase(db, migrations)).toBe(0);
	});

	test('rollbackDatabase returns zero when nothing has been applied', async () => {
		const { db } = createMemoryDb();

		expect(await rollbackDatabase(db, migrations)).toBe(0);
	});

	test('ensureMigrationsTable creates the tracking table', async () => {
		const { db } = createMemoryDb();

		await ensureMigrationsTable(db);
		expect(await getAppliedMigrations(db)).toEqual([]);
	});

	test('getMigrationStatus reports pending, applied and missing migrations', async () => {
		const { db, applied } = createMemoryDb();

		expect(await getMigrationStatus(db, migrations)).toEqual([
			{ name: '0001_create_widgets', status: 'pending', batch: null },
			{ name: '0002_add_widget_color', status: 'pending', batch: null },
		]);

		await migrateDatabase(db, migrations);
		applied.push({ name: 'newer_deployment', batch: 2 });
		expect(await getMigrationStatus(db, migrations)).toEqual([
			{ name: '0001_create_widgets', status: 'up', batch: 1 },
			{ name: '0002_add_widget_color', status: 'up', batch: 1 },
			{ name: 'newer_deployment', status: 'missing', batch: 2 },
		]);
	});

	test('rollbackDatabase rolls back the latest batch', async () => {
		const { db, applied, tables } = createMemoryDb();

		await migrateDatabase(db, migrations);

		const rolledBack = await rollbackDatabase(db, migrations);

		expect(rolledBack).toBe(2);
		expect(applied).toHaveLength(0);
		expect(tables.has('widgets')).toBe(false);
	});

	test('rollback reports its steps only after their shared transaction commits', async () => {
		const { db, applied } = createMemoryDb();

		const completed: string[] = [];

		let inTransaction = false;

		let transactions = 0;

		const transactional: MigrationDatabase = {
			...db,
			async begin(work) {
				inTransaction = true;
				transactions++;
				try {
					await db.begin(work);
				} finally {
					inTransaction = false;
				}
			},
		};

		await migrateDatabase(db, migrations);
		expect(
			await rollbackDatabase(transactional, migrations, {
				onRolledBack(name) {
					expect(inTransaction).toBe(false);
					expect(applied.some((row) => row.name === name)).toBe(false);
					completed.push(name);
				},
			}),
		).toBe(2);
		expect(completed).toEqual(['0002_add_widget_color', '0001_create_widgets']);
		// One transaction reads the plan; one runs both downs.
		expect(transactions).toBe(2);
		expect(applied).toEqual([]);
	});

	test('a down that fails late in the batch undoes the steps before it', async () => {
		const { db, applied } = createMemoryDb();

		const completed: string[] = [];

		const started: string[] = [];

		const rollbackMigrations = migrations.map((migration, index) =>
			index === 0
				? {
						...migration,
						async down() {
							throw new Error('forced down failure');
						},
					}
				: migration,
		);

		await migrateDatabase(db, rollbackMigrations);
		await expect(
			rollbackDatabase(db, rollbackMigrations, {
				onMigration: (name) => started.push(name),
				onRolledBack: (name) => completed.push(name),
			}),
		).rejects.toMatchObject({
			message:
				'Migration 0001_create_widgets failed during down. None of the 2 migrations in this transaction was rolled back.',
			cause: expect.objectContaining({ message: 'forced down failure' }),
		});
		expect(started).toEqual(['0002_add_widget_color', '0001_create_widgets']);
		expect(completed).toEqual([]);
		expect(applied).toEqual([
			{ name: '0001_create_widgets', batch: 1 },
			{ name: '0002_add_widget_color', batch: 1 },
		]);
	});

	test('freshDatabase resets and re-applies migrations', async () => {
		const { db, applied } = createMemoryDb();

		await migrateDatabase(db, migrations);
		await freshDatabase(db, migrations);
		expect(applied).toHaveLength(2);
	});

	test('migrateDatabase throws when migration record cannot be inserted', async () => {
		const applied: { name: string; batch: number; checksum?: string }[] = [];

		const db: MigrationDatabase = {
			begin: async (work) => work(db),
			async unsafe<T>(query: string, _params: readonly unknown[] = []): Promise<T[]> {
				if (query.includes('CREATE TABLE IF NOT EXISTS framework_migrations')) {
					return [];
				}

				if (query.includes('SELECT name, batch')) {
					return applied.map((row) => ({ ...row })) as unknown as T[];
				}

				if (query.startsWith('INSERT INTO framework_migrations')) {
					return [] as unknown as T[];
				}

				if (query.includes('CREATE TABLE IF NOT EXISTS widgets')) {
					return [];
				}

				return [];
			},
		};

		await expect(migrateDatabase(db, migrations)).rejects.toMatchObject({
			message: 'Migration 0001_create_widgets failed during up.',
			cause: { message: 'Migration 0001_create_widgets was applied but not recorded.' },
		});
	});

	test('loadMigrationsFromDirectory imports migration modules', async () => {
		const loaded = await loadMigrationsFromDirectory(
			join(import.meta.dir, '../../src/db/migrations'),
		);

		expect(loaded.length).toBeGreaterThan(20);
		expect(loaded[0]?.name).toMatch(/^0001_/);
	});

	test('records migrations with PostgreSQL placeholders', async () => {
		try {
			const { db, applied } = createMemoryDb();

			const queries: string[] = [];

			const originalUnsafe = db.unsafe.bind(db);

			db.unsafe = async <T = unknown>(query: string, params: readonly unknown[] = []) => {
				queries.push(query);

				return originalUnsafe<T>(query, params);
			};

			expect(await migrateDatabase(db, migrations.slice(0, 1))).toBe(1);
			expect(applied).toHaveLength(1);
			expect(queries.some((query) => query.includes('name TEXT PRIMARY KEY'))).toBe(true);
			expect(queries.some((query) => query.includes('VALUES ($1, $2, $3)'))).toBe(true);
		} finally {
		}
	});
});

describe('fresh migration safeguards', () => {
	test('rollback retains guards while fresh bypasses the down operation entirely', async () => {
		const { db } = createMemoryDb();

		const migration: Migration = {
			name: 'protected',
			async up() {},
			async down(_db, context) {
				await guardMigrationRollback(context, {
					hasHistory: async () => true,
					message: 'Protected history',
				});
			},
		};

		await migrateDatabase(db, [migration]);
		await expect(rollbackDatabase(db, [migration])).rejects.toMatchObject({
			cause: { message: 'Protected history' },
		});
		await freshDatabase(db, [migration]);
		expect(await getMigrationStatus(db, [migration])).toEqual([
			{ name: 'protected', status: 'up', batch: 1 },
		]);
	});
	test('production and staging fail before database access', async () => {
		const previous = process.env.APP_ENV;

		const previousNode = process.env.NODE_ENV;

		try {
			for (const [app, node] of [
				['production', 'development'],
				['staging', 'test'],
				['unknown-environment', 'development'],
				[' StAgInG ', 'development'],
				['local', 'production'],
				['test', ' PRODUCTION '],
			]) {
				process.env.APP_ENV = app;
				process.env.NODE_ENV = node;
				const db: MigrationDatabase = {
					unsafe() {
						throw new Error('Database must not be touched');
					},
				};

				await expect(freshDatabase(db, [])).rejects.toThrow('development/test');
			}
		} finally {
			if (previous === undefined) {
				delete process.env.APP_ENV;
			} else {
				process.env.APP_ENV = previous;
			}

			if (previousNode === undefined) {
				delete process.env.NODE_ENV;
			} else {
				process.env.NODE_ENV = previousNode;
			}
		}
	});
	test('production and staging permit normal migrate/rollback without bypassing history guards', async () => {
		const previous = process.env.APP_ENV;

		const previousNode = process.env.NODE_ENV;

		try {
			for (const environment of ['production', 'staging']) {
				process.env.APP_ENV = environment;
				process.env.NODE_ENV = 'production';
				const { db, applied } = createMemoryDb();

				let historyChecks = 0;

				const protectedMigration: Migration = {
					name: 'protected',
					async up() {},
					async down(_db, context) {
						expect(context).toBeUndefined();
						await guardMigrationRollback(context, {
							hasHistory() {
								historyChecks += 1;

								return true;
							},
							message: 'Retain history',
						});
					},
				};

				const ordinary: Migration = {
					name: 'ordinary',
					async up() {},
					async down(_db, context) {
						expect(context).toBeUndefined();
					},
				};

				expect(await migrateDatabase(db, [protectedMigration])).toBe(1);
				expect(await migrateDatabase(db, [ordinary])).toBe(1);
				expect(await rollbackDatabase(db, [ordinary])).toBe(1);
				await expect(rollbackDatabase(db, [protectedMigration])).rejects.toMatchObject({
					cause: { message: 'Retain history' },
				});
				await expect(freshDatabase(db, [protectedMigration])).rejects.toThrow('development/test');
				expect(historyChecks).toBe(1);
				expect(applied.map((row) => row.name)).toEqual(['protected']);
			}
		} finally {
			if (previous === undefined) {
				delete process.env.APP_ENV;
			} else {
				process.env.APP_ENV = previous;
			}

			if (previousNode === undefined) {
				delete process.env.NODE_ENV;
			} else {
				process.env.NODE_ENV = previousNode;
			}
		}
	});
});

describe('fresh reset progress', () => {
	test('a rollback failure undoes the completed downs', async () => {
		const { db, applied } = createMemoryDb();

		let blocked = true;

		const definitions: Migration[] = [
			{
				name: 'base',
				async up() {},
				async down() {
					if (blocked) {
						throw new Error('Injected refusal');
					}
				},
			},
			{ name: 'later', async up() {}, async down() {} },
		];

		await migrateDatabase(db, definitions);
		await expect(rollbackDatabase(db, definitions)).rejects.toMatchObject({
			cause: { message: 'Injected refusal' },
		});
		expect(applied.map((row) => row.name)).toEqual(['base', 'later']);
		expect(await migrateDatabase(db, definitions)).toBe(0);
		blocked = false;
		expect(await rollbackDatabase(db, definitions)).toBe(2);
		expect(applied).toEqual([]);
	});
	test('completed down records use dialect placeholders', async () => {
		try {
			const { db } = createMemoryDb();

			const original = db.unsafe.bind(db);

			const removals: { sql: string; params: readonly unknown[] }[] = [];

			db.unsafe = async <T = unknown>(sql: string, params: readonly unknown[] = []) => {
				if (sql.startsWith('DELETE FROM framework_migrations WHERE name')) {
					removals.push({ sql, params });
				}

				return original<T>(sql, params);
			};
			await migrateDatabase(db, migrations);
			await rollbackDatabase(db, migrations);
			expect(removals.map((row) => row.sql)).toEqual([
				'DELETE FROM framework_migrations WHERE name = $1',
				'DELETE FROM framework_migrations WHERE name = $1',
			]);
			expect(removals.map((row) => row.params[0])).toEqual([
				migrations[1]?.name,
				migrations[0]?.name,
			]);
		} finally {
		}
	});
	test('history removal failure stops before earlier downs and never clears all history', async () => {
		const { db, applied } = createMemoryDb();

		const definitions: Migration[] = [
			{
				name: 'base',
				async up() {},
				async down() {
					throw new Error('Must not reach earlier down');
				},
			},
			{ name: 'later', async up() {}, async down() {} },
		];

		await migrateDatabase(db, definitions);
		const original = db.unsafe.bind(db);

		db.unsafe = async <T = unknown>(sql: string, params: readonly unknown[] = []) => {
			if (sql.startsWith('DELETE FROM framework_migrations WHERE name')) {
				throw new Error('History write unavailable');
			}

			return original<T>(sql, params);
		};
		await expect(rollbackDatabase(db, definitions)).rejects.toMatchObject({
			cause: { message: 'History write unavailable' },
		});
		expect(applied.map((row) => row.name)).toEqual(['base', 'later']);
	});
	test('a failed transactional reapplication preserves the original schema and history', async () => {
		const { db, applied } = createMemoryDb();

		let refuseUp = false;

		const definitions: Migration[] = [
			{ name: 'base', async up() {}, async down() {} },
			{
				name: 'later',
				async up() {
					if (refuseUp) {
						throw new Error('Injected up refusal');
					}
				},
				async down() {},
			},
		];

		await migrateDatabase(db, definitions);
		refuseUp = true;
		await expect(freshDatabase(db, definitions)).rejects.toThrow('Injected up refusal');
		expect(applied.map((row) => row.name)).toEqual(['base', 'later']);
		refuseUp = false;
		await freshDatabase(db, definitions);
		expect(applied.map((row) => row.name)).toEqual(['base', 'later']);
	});
});

describe('migration preflight', () => {
	test('malformed and duplicate definitions fail before any database or callback effects', async () => {
		const valid = migrations[0];

		const invalid = [
			null,
			{},
			{ name: '' },
			{ name: '   ', up() {}, down() {} },
			{ name: 1, up() {}, down() {} },
			{ name: 'bad', up: true, down() {} },
			{ name: 'bad', up() {} },
			{ name: 'bad', up() {}, down: 1 },
			{ name: 'bad', transactional: 'false', up() {}, down() {} },
			[],
		];

		const denied: MigrationDatabase = {
			unsafe() {
				throw new Error('Database touched');
			},
		};

		const callback = () => {
			throw new Error('Callback touched');
		};

		for (const entries of [...invalid.map((item) => [valid, item]), [valid, valid]]) {
			const definitions: Migration[] = entries as Migration[];

			for (const operation of [
				() => migrateDatabase(denied, definitions, { advisoryLock: true, onMigration: callback }),
				() => runPendingMigrations(denied, definitions, { onMigration: callback }),
				() => rollbackDatabase(denied, definitions, { onMigration: callback }),
				() =>
					freshDatabase(denied, definitions, {
						advisoryLock: true,
						onMigration: callback,
					}),
				() => getMigrationStatus(denied, definitions),
			]) {
				await expect(operation()).rejects.toThrow(/Invalid|Duplicate/);
			}
		}

		await expect(migrateDatabase(denied, JSON.parse('{}'))).rejects.toThrow('must be an array');
	});

	test('missing applied definitions block rollback but do not prevent fresh', async () => {
		const { db, applied } = createMemoryDb();

		await migrateDatabase(db, migrations);

		await expect(rollbackDatabase(db, migrations.slice(0, 1))).rejects.toThrow(
			'missing applied migration definitions',
		);

		await freshDatabase(db, migrations.slice(0, 1));
		expect(applied.map(({ name }) => name)).toEqual(['0001_create_widgets']);
	});

	test('forward migration and latest rollback allow older applied definitions outside the supplied set', async () => {
		const { db, applied } = createMemoryDb();

		await migrateDatabase(db, migrations.slice(0, 1));
		expect(await migrateDatabase(db, migrations.slice(1))).toBe(1);
		expect(await rollbackDatabase(db, migrations.slice(1))).toBe(1);
		expect(applied.map((row) => row.name)).toEqual(['0001_create_widgets']);
		expect(await migrateDatabase(db, [])).toBe(0);
	});

	test('fresh rebuilds the schema and never calls down', async () => {
		const { db, applied } = createMemoryDb();

		const definition: Migration = {
			name: 'known',
			async up() {},
			async down() {
				// Simulate a record appearing after preflight; this is not writer exclusion.
				applied.push({ name: 'unrelated', batch: 2 });
			},
		};

		await migrateDatabase(db, [definition]);
		await freshDatabase(db, [definition]);
		expect(applied.map((row) => row.name)).toEqual(['known']);
	});

	test('directory loading rejects malformed exports and reports duplicate source files', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'migration-preflight-'));

		try {
			const valid = 'export default {name:"0001_valid", async up(){}, async down(){}};';

			for (const name of [
				'types.ts',
				'index.ts',
				'runner.ts',
				'advisoryLock.ts',
				'types.js',
				'index.js',
				'runner.js',
				'advisoryLock.js',
				'migration.d.ts',
				'migrationDatabase.ts',
				'migrationDatabase.js',
				'execution.ts',
				'execution.js',
			]) {
				await Bun.write(
					join(dir, name),
					'// Reserved infrastructure and declarations are not migrations.',
				);
			}

			await Bun.write(join(dir, '0001_valid.ts'), valid);
			for (const [index, source] of [
				'export const name="missing default";',
				'export default null;',
				'export default {name:"bad",async up(){}};',
			].entries()) {
				const file = join(dir, `0002_bad_${index}.ts`);

				await Bun.write(file, source);
				await expect(loadMigrationsFromDirectory(dir)).rejects.toThrow(file);
				await rm(file);
			}

			const duplicate = join(dir, '0002_duplicate.js');

			await Bun.write(duplicate, valid);
			await expect(loadMigrationsFromDirectory(dir)).rejects.toThrow('Duplicate migration name');
			await expect(loadMigrationsFromDirectory(dir)).rejects.toThrow('0001_valid.ts');
			await expect(loadMigrationsFromDirectory(dir)).rejects.toThrow('0002_duplicate.js');
			await rm(duplicate);
			expect((await loadMigrationsFromDirectory(dir)).map((item) => item.name)).toEqual([
				'0001_valid',
			]);
			await rm(join(dir, '0001_valid.ts'));
			expect(await loadMigrationsFromDirectory(dir)).toEqual([]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

test('destructive reset follows its captured environment and retains the production guard', async () => {
	const previousApp = process.env.APP_ENV,
		previousNode = process.env.NODE_ENV;

	try {
		const environment = Object.freeze({ APP_ENV: 'local', NODE_ENV: 'test' });

		process.env.APP_ENV = 'production';
		process.env.NODE_ENV = 'production';
		const { db, tables } = createMemoryDb();

		await migrateDatabase(db, migrations);
		await freshDatabase(db, migrations, { environment });
		expect(tables.has('widgets')).toBe(true);
		process.env.APP_ENV = 'local';
		process.env.NODE_ENV = 'test';
		for (const APP_ENV of ['production', 'staging']) {
			await expect(freshDatabase(db, migrations, { environment: { APP_ENV } })).rejects.toThrow(
				'only available in development/test',
			);
			expect(tables.has('widgets')).toBe(true);
		}
	} finally {
		if (previousApp === undefined) {
			delete process.env.APP_ENV;
		} else {
			process.env.APP_ENV = previousApp;
		}

		if (previousNode === undefined) {
			delete process.env.NODE_ENV;
		} else {
			process.env.NODE_ENV = previousNode;
		}
	}
});

test('migration status and writes detect changed migration source', async () => {
	const { db } = createMemoryDb();

	const dir = await mkdtemp(join(tmpdir(), 'migration-checksum-'));

	try {
		const file = join(dir, '0001_fixture.ts');

		const valid = 'export default { name: "0001_fixture", async up() {}, async down() {} };';

		await Bun.write(file, valid);
		await migrateDatabase(db, await loadMigrationsFromDirectory(dir));

		await Bun.write(file, `${valid}\n// deliberate source change\n`);
		const changed = await loadMigrationsFromDirectory(dir);

		expect(await getMigrationStatus(db, changed)).toEqual([
			{ name: '0001_fixture', status: 'changed', batch: 1 },
		]);
		const refusal =
			'The file of applied migration 0001_fixture has changed. Restore it and add a new migration';

		// Nothing ran, so the refusal is not reported as a failure "during up".
		await expect(migrateDatabase(db, changed)).rejects.toThrow(new Error(`${refusal}.`));
		await expect(rollbackDatabase(db, changed)).rejects.toThrow(new Error(`${refusal}.`));
		for (const run of [migrateDatabase, rollbackDatabase]) {
			await expect(run(db, changed, { resetHint: 'reset it' })).rejects.toThrow(
				new Error(`${refusal}, or reset it.`),
			);
		}

		await Bun.write(file, valid.replace('0001_fixture', 'different'));
		await expect(loadMigrationsFromDirectory(dir)).rejects.toThrow('matching its filename');
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('migrate stops before later definitions when previously observed history disappears', async () => {
	const { db, applied } = createMemoryDb();

	const begin = db.begin;

	let transactions = 0;

	const started: string[] = [];

	db.begin = async (work) => {
		if (++transactions === 2) {
			applied.length = 0;
		}

		return begin(work);
	};

	await expect(
		migrateDatabase(db, migrations, { onMigration: (name) => started.push(name) }),
	).rejects.toMatchObject({
		cause: { message: 'Applied migration history changed during migrate. Retry the command.' },
	});
	expect(started).toEqual(['0001_create_widgets']);
});

test('rollback step selects the newest definitions and skips a concurrent removal', async () => {
	const { db, applied } = createMemoryDb();

	const completed: string[] = [];

	await migrateDatabase(db, migrations);
	await expect(rollbackDatabase(db, migrations, { step: 0 })).rejects.toThrow(
		'Rollback step must be a positive integer.',
	);
	expect(applied.map(({ name }) => name)).toEqual(['0001_create_widgets', '0002_add_widget_color']);
	expect(
		await rollbackDatabase(db, migrations, {
			step: 1,
			onRolledBack: (name) => completed.push(name),
		}),
	).toBe(1);
	expect(completed).toEqual(['0002_add_widget_color']);
	expect(applied.map(({ name }) => name)).toEqual(['0001_create_widgets']);

	const begin = db.begin;

	db.begin = async (work) => {
		const result = await begin(work);

		// Simulate another runner completing the rollback after this runner's plan was read.
		applied.length = 0;

		return result;
	};

	expect(
		await rollbackDatabase(db, migrations, { onRolledBack: (name) => completed.push(name) }),
	).toBe(0);
	expect(completed).toEqual(['0002_add_widget_color']);
});

test('rollback aborts an older plan when a newer migration has been applied', async () => {
	const { db, applied, tables } = createMemoryDb();

	const begin = db.begin;

	const started: string[] = [];

	await migrateDatabase(db, migrations);
	db.begin = async (work) => {
		const result = await begin(work);

		db.begin = begin;
		applied.push({ name: 'concurrent_dependency', batch: 2 });

		return result;
	};
	await expect(
		rollbackDatabase(db, migrations, { onMigration: (name) => started.push(name) }),
	).rejects.toMatchObject({
		cause: { message: 'Applied migration history changed during rollback. Retry the command.' },
	});
	expect(started).toEqual([]);
	expect(tables.has('widgets')).toBe(true);
	expect(applied.map(({ name }) => name)).toEqual([
		'0001_create_widgets',
		'0002_add_widget_color',
		'concurrent_dependency',
	]);
});

test('fresh verifies the database before resetting it and fails when history cannot be recorded', async () => {
	const { db, applied, tables } = createMemoryDb();

	const environment = { APP_ENV: 'test' };

	const original = db.unsafe.bind(db);

	const drop = 'DROP SCHEMA IF EXISTS public CASCADE';

	const insert = 'INSERT INTO framework_migrations';

	let verified = false;

	const destructiveStatements: string[] = [];

	await migrateDatabase(db, migrations);
	db.unsafe = async <T>(query: string, params: readonly unknown[] = []) => {
		if (query === 'SELECT current_database() AS name' && !verified) {
			return [];
		}

		if (query === drop) {
			destructiveStatements.push(query);
		}

		return query.startsWith(insert) ? [] : original<T>(query, params);
	};

	await expect(freshDatabase(db, migrations, { environment })).rejects.toThrow(
		'Could not verify the PostgreSQL database before resetting its schema.',
	);
	expect(destructiveStatements).toEqual([]);
	verified = true;
	await expect(freshDatabase(db, migrations, { environment })).rejects.toThrow(
		'Migration 0001_create_widgets was applied but not recorded.',
	);
	expect(destructiveStatements).toEqual([drop]);
	expect(tables.has('widgets')).toBe(true);
	expect(applied.map(({ name }) => name)).toEqual(['0001_create_widgets', '0002_add_widget_color']);
});

test('mixed fresh and rollback use a reservation for standalone migrations', async () => {
	const { db, applied, tables } = createMemoryDb();

	const environment = { APP_ENV: 'test' };

	const [base, later] = migrations;

	const definitions = [base, { ...later, transactional: false }];

	await migrateDatabase(db, migrations);
	await expect(freshDatabase(db, definitions, { environment })).rejects.toThrow(
		'Reset with nontransactional migrations requires reserve().',
	);
	expect(applied.map(({ name }) => name)).toEqual([base.name, later.name]);
	expect(tables.has('widgets')).toBe(true);

	const calls: string[] = [];

	db.reserve = async () => {
		calls.push('reserve');

		return {
			...db,
			release() {
				calls.push('release');
			},
		};
	};

	await freshDatabase(db, definitions, {
		environment,
		onMigration: (name) => calls.push(name),
	});
	expect(calls).toEqual(['reserve', base.name, later.name, 'release']);
	expect(tables.has('widgets')).toBe(true);
	expect(applied.map(({ name }) => name)).toEqual([base.name, later.name]);

	calls.length = 0;
	expect(
		await rollbackDatabase(db, definitions, { onRolledBack: (name) => calls.push(name) }),
	).toBe(2);
	expect(calls).toEqual(['reserve', 'release', later.name, base.name]);
	expect(applied).toEqual([]);
	expect(tables.has('widgets')).toBe(false);
});
