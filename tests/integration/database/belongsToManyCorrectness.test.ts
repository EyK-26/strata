import { expect, test } from 'bun:test';

import { BaseRepository } from '@getstrata/core/database/baseRepository';
import { defineRepository } from '@getstrata/core/database/definitions';
import { defineModel, Model, op } from '@getstrata/core/database/model';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { defineTable } from '@getstrata/core/database/table';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

class Tag extends Model<{ id: number; name: string; deleted_at: string | null }, 'id'> {}

class Owner extends Model<{ id: number }, 'id'> {
	tags() {
		return this.belongsToMany(tagDefinition, 'Select', 'From', 'To');
	}
}

const tags = defineRepository({
	name: 'sync.tags',
	table: defineTable<{ id: number; name: string; deleted_at: string | null }, 'id'>({
		name: 'Group',
		primaryKey: 'id',
		columns: ['id', 'name', 'deleted_at'],
		softDeletes: true,
	}),
	dependencies: [] as const,
	create: (binding) => new BaseRepository(binding),
});

const owners = defineRepository({
	name: 'sync.owners',
	table: defineTable<{ id: number }, 'id'>({
		name: 'Order',
		primaryKey: 'id',
		columns: ['id'],
	}),
	dependencies: [] as const,
	create: (binding) => new BaseRepository(binding),
});

const tagDefinition = defineModel({
	name: 'SyncTag',
	repository: tags,
	dependencies: [] as const,
	attributes: { timestamps: false },
	construct: (state, binding) => new Tag(state, binding),
});

const ownerDefinition = defineModel({
	name: 'SyncOwner',
	repository: owners,
	dependencies: [] as const,
	attributes: { timestamps: false },
	construct: (state, binding) => new Owner(state, binding),
});

type Statement = { text: string; params: readonly unknown[] };

function fixture(work: (database: DatabaseSession, trace: Statement[]) => Promise<void>) {
	const trace: Statement[] = [];

	return withIsolatedBoundDatabase(
		'btm_correctness',
		{
			definition: {
				default: 'main',
				repositories: [tags, owners],
				models: [tagDefinition, ownerDefinition],
			},
			observe: (statement) => trace.push(statement),
		},
		async (database) => {
			await database.execute({
				text: 'CREATE TABLE "Select" ("From" INTEGER NOT NULL, "To" INTEGER NOT NULL CHECK ("To" > 0), note TEXT, stamp BIGSERIAL)',
				params: [],
			});
			await database.execute({
				text: 'CREATE TABLE "Group" (id INTEGER PRIMARY KEY, name TEXT, deleted_at TEXT)',
				params: [],
			});
			trace.length = 0;
			await work(database, trace);
		},
	);
}

test('sync changes only the delta and preserves unchanged pivot rows and values', () =>
	fixture(async (database, trace) => {
		const owner = database.model(ownerDefinition).hydrate({ id: 1 });

		await database.execute({
			text: 'INSERT INTO "Select" ("From", "To", note) VALUES (1, 1, \'kept\'), (1, 2, \'removed\'), (2, 4, \'other\')',
			params: [],
		});
		const before = await database.execute({
			text: 'SELECT stamp, note FROM "Select" WHERE "From" = 1 AND "To" = 1',
			params: [],
		});

		trace.length = 0;
		await owner.tags().withPivotValues({ note: 'new' }).sync([1, 3, 3n, '3']);
		const changes = trace.filter((statement) => /^(INSERT|DELETE|UPDATE)/.test(statement.text));

		expect(changes).toHaveLength(2);
		expect(changes[0]?.params).toEqual([1, 2]);
		expect(changes[1]?.params).toEqual([1, '3', 'new']);
		expect(
			await database.execute({
				text: 'SELECT stamp, note FROM "Select" WHERE "From" = 1 AND "To" = 1',
				params: [],
			}),
		).toEqual(before);
		expect(
			await database.execute({
				text: 'SELECT "From", "To", note FROM "Select" ORDER BY "From", "To"',
				params: [],
			}),
		).toEqual([
			{ From: 1, To: 1, note: 'kept' },
			{ From: 1, To: 3, note: 'new' },
			{ From: 2, To: 4, note: 'other' },
		]);

		trace.length = 0;
		await owner.tags().withPivotValues({ note: 'must not overwrite' }).sync([3, 1]);
		expect(trace.some((statement) => /^(INSERT|DELETE|UPDATE)/.test(statement.text))).toBe(false);
		await owner.tags().sync([]);
		expect(
			await database.execute({
				text: 'SELECT "From", "To", note FROM "Select"',
				params: [],
			}),
		).toEqual([{ From: 2, To: 4, note: 'other' }]);
	}));

test('failed sync rolls back its delta, including savepoints and outer transactions', () =>
	fixture(async (database) => {
		const owner = database.model(ownerDefinition).hydrate({ id: 1 });

		await owner.tags().withPivotValues({ note: 'original' }).attach([1, 2]);
		await expect(owner.tags().sync([2, -1])).rejects.toThrow();
		await database.transaction(async (transaction) => {
			const nested = transaction.model(ownerDefinition).hydrate({ id: 1 });

			await expect(nested.tags().sync([2, -1])).rejects.toThrow();
			await nested.tags().attach(3);
		});
		await expect(
			database.transaction(async (transaction) => {
				await transaction.model(ownerDefinition).hydrate({ id: 1 }).tags().sync([2, 4]);

				throw new Error('outer rollback');
			}),
		).rejects.toThrow('outer rollback');
		expect(
			await database.execute({
				text: 'SELECT "To", note FROM "Select" ORDER BY "To"',
				params: [],
			}),
		).toEqual([
			{ To: 1, note: 'original' },
			{ To: 2, note: 'original' },
			{ To: 3, note: null },
		]);
	}));

test('sync uses database equality for noncanonical numeric identifiers', () =>
	fixture(async (database) => {
		const owner = database.model(ownerDefinition).hydrate({ id: 1 });

		await owner.tags().withPivotValues({ note: 'original' }).attach([1, 2]);
		const before = await database.execute({
			text: 'SELECT stamp, note FROM "Select" WHERE "To" = 2',
			params: [],
		});

		await owner.tags().withPivotValues({ note: 'replacement' }).sync(['02', '+2', ' 2 ']);
		expect(
			await database.execute({
				text: 'SELECT stamp, note FROM "Select" WHERE "To" = 2',
				params: [],
			}),
		).toEqual(before);
		expect(
			await database.execute({
				text: 'SELECT "To" FROM "Select"',
				params: [],
			}),
		).toEqual([{ To: 2 }]);
	}));

test('sync retains pivot values under database text collation', () =>
	fixture(async (database) => {
		await database.execute({
			text: "CREATE COLLATION pivot_nocase (provider = icu, locale = 'und-u-ks-level2', deterministic = false)",
			params: [],
		});
		await database.execute({ text: 'DROP TABLE "Select"', params: [] });
		await database.execute({
			text: 'CREATE TABLE "Select" ("From" INTEGER, "To" TEXT COLLATE pivot_nocase, note TEXT, stamp BIGSERIAL)',
			params: [],
		});
		const owner = database.model(ownerDefinition).hydrate({ id: 1 });

		await owner.tags().withPivotValues({ note: 'original' }).attach(['alpha', 'obsolete']);
		const before = await database.execute({
			text: 'SELECT stamp, note FROM "Select" WHERE "To" = \'alpha\'',
			params: [],
		});

		await owner.tags().withPivotValues({ note: 'new' }).sync(['ALPHA', 'beta', 'BETA']);
		expect(
			await database.execute({
				text: 'SELECT stamp, note FROM "Select" WHERE "To" = \'alpha\'',
				params: [],
			}),
		).toEqual(before);
		expect(
			await database.execute({
				text: 'SELECT "To", note FROM "Select" ORDER BY "To"',
				params: [],
			}),
		).toEqual([
			{ To: 'alpha', note: 'original' },
			{ To: 'beta', note: 'new' },
		]);
	}));

test('sync removes unwanted null pivot links while retaining selected null rows', () =>
	fixture(async (database) => {
		await database.execute({
			text: 'ALTER TABLE "Select" ALTER COLUMN "To" DROP NOT NULL',
			params: [],
		});
		const owner = database.model(ownerDefinition).hydrate({ id: 1 });

		await owner.tags().withPivotValues({ note: 'original' }).attach([null, 1]);
		await owner.tags().withPivotValues({ note: 'new' }).sync([null]);
		expect(await database.execute({ text: 'SELECT "To", note FROM "Select"', params: [] })).toEqual(
			[{ To: null, note: 'original' }],
		);
		await owner.tags().sync([2]);
		expect(await database.execute({ text: 'SELECT "To" FROM "Select"', params: [] })).toEqual([
			{ To: 2 },
		]);
		await owner.tags().attach(null);
		await owner.tags().sync([]);
		expect(await database.execute({ text: 'SELECT * FROM "Select"', params: [] })).toEqual([]);
	}));

test(
	'one bounded-parameter read handles large pivots, duplicates, soft deletes and modifiers',
	() =>
		fixture(async (database, trace) => {
			await database.execute({
				text: `INSERT INTO "Group" SELECT value, 'tag-' || value, CASE WHEN value = 2 THEN 'deleted' ELSE NULL END FROM generate_series(1, 65536) AS value`,
				params: [],
			});
			await database.execute({
				text: 'INSERT INTO "Select" ("From", "To") SELECT 1, value FROM generate_series(1, 65536) AS value UNION ALL SELECT 1, 1',
				params: [],
			});
			const owner = database.model(ownerDefinition).hydrate({ id: 1 });

			trace.length = 0;
			const rows = await owner.tags().orderBy({ id: 'DESC' }).get();

			expect(rows).toHaveLength(65535);
			expect(rows[0]?.id).toBe(65536);
			expect(trace).toHaveLength(1);
			expect(trace[0]?.params).toEqual([1]);
			expect(trace[0]?.text).toContain('EXISTS');
			expect(trace[0]?.text).toContain('"Select"');
			expect(await owner.tags().count()).toBe(65535);
			expect(
				await owner
					.tags()
					.where({ id: op({ lte: 3 }) })
					.orderBy({ id: 'ASC' })
					.pluck('id'),
			).toEqual([1, 3]);
			expect(await owner.tags().where({ id: 3 }).value('name')).toBe('tag-3');
			expect((await owner.tags().where({ id: 3 }).first())?.id).toBe(3);
		}),
	20_000,
);

test('an unsaved parent returns empty reads without executing SQL', () =>
	fixture(async (database, trace) => {
		const owner = database.model(ownerDefinition).newFromRecord({}, false);

		trace.length = 0;
		expect(await owner.tags().get()).toEqual([]);
		expect(await owner.tags().first()).toBeNull();
		expect(await owner.tags().count()).toBe(0);
		expect(await owner.tags().pluck('id')).toEqual([]);
		expect(await owner.tags().pluck('name', 'id')).toEqual(new Map());
		expect(await owner.tags().value('name')).toBeNull();
		await expect(owner.tags().attach([1])).rejects.toThrow('parent key');
		await expect(owner.tags().sync([1])).rejects.toThrow('parent key');
		await expect(owner.tags().detach()).rejects.toThrow('parent key');
		await expect(owner.tags().toggle([1])).rejects.toThrow('parent key');
		expect(trace).toEqual([]);
	}));

test('eager pivot queries quote reserved identifiers and preserve owner isolation', () =>
	fixture(async (database) => {
		for (const text of [
			'CREATE TABLE "Order"(id INTEGER PRIMARY KEY)',
			'INSERT INTO "Order" VALUES(1),(2)',
			`INSERT INTO "Group" VALUES (1,'blue',NULL),(2,'red',NULL),(3,'hidden','deleted')`,
			'INSERT INTO "Select" ("From","To") VALUES(1,1),(2,2),(2,3)',
		]) {
			await database.execute({ text, params: [] });
		}

		const owners = await database
			.model(ownerDefinition)
			.query()
			.with('tags')
			.orderBy({ id: 'asc' })
			.get();

		expect(owners.map((owner) => owner.loaded('tags'))).toEqual([
			[expect.objectContaining({ id: 1 })],
			[expect.objectContaining({ id: 2 })],
		]);
	}));
