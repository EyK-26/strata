import { expect, test as bunTest } from 'bun:test';

import { defineModel, field } from '#core/database/model';
import type { DatabaseSession } from '#core/database/session';
import { defineTable } from '#core/database/table';
import type { TableQuery } from '#core/database/tableQuery';
import type { KeysetCursor } from '#core/pagination/index';

import type { SqlStatement } from '../../../src/core/database/driverPorts';
import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

type Row = {
	id: number;
	stamp: string;
	active: number;
	label: string;
	score: number;
	deleted_at: string | null;
};

const table = defineTable<Row, 'id'>({
	name: 'keyset_rows',
	primaryKey: 'id',
	columns: ['id', 'stamp', 'active', 'label', 'score', 'deleted_at'],
	softDeletes: true,
});

class VisibleModel extends defineModel({
	table: 'keyset_rows',
	fields: {
		id: field.number(),
		stamp: field.string(),
		active: field.number(),
		label: field.string(),
		score: field.number(),
		deleted_at: field.nullable(field.string()),
		hidden_at: field.nullable(field.string()),
	},
	softDeletes: { column: 'hidden_at' },
}) {}

class ChildModel extends defineModel({
	table: 'keyset_rows',
	fields: {
		id: field.number(),
		stamp: field.string(),
		active: field.number(),
		label: field.string(),
		score: field.number(),
		deleted_at: field.nullable(field.string()),
	},
	softDeletes: true,
}) {}

class ParentModel extends defineModel({
	table: 'keyset_rows',
	fields: {
		id: field.number(),
		stamp: field.string(),
		active: field.number(),
		label: field.string(),
		score: field.number(),
		deleted_at: field.nullable(field.string()),
	},
	softDeletes: true,
}) {
	children() {
		return this.hasMany(ChildModel, 'active');
	}
}

const collisionTable = defineTable<{ id: number; __STRATA_KEYSET_0: string }, 'id'>({
	name: 'keyset_rows',
	primaryKey: 'id',
	columns: ['id', '__STRATA_KEYSET_0'],
});

function requireCursor(cursor: KeysetCursor | null): KeysetCursor {
	if (!cursor) {
		throw Error('Expected a continuation cursor.');
	}

	return cursor;
}

const order = [
	{ column: 'stamp', direction: 'desc' },
	{ column: 'id', direction: 'desc' },
] as const;

function bound(database: DatabaseSession) {
	return { Visible: database.model(VisibleModel), Parent: database.model(ParentModel) };
}

async function withFixture(
	work: (ports: {
		pageQuery: TableQuery<Row, 'id'>;
		db: { unsafe: <T>(text: string, params?: readonly unknown[]) => Promise<readonly T[]> };
		Visible: ReturnType<typeof bound>['Visible'];
		Parent: ReturnType<typeof bound>['Parent'];
		statements: SqlStatement[];
		collisionQuery: TableQuery<{ id: number; __STRATA_KEYSET_0: string }, 'id'>;
	}) => unknown,
) {
	const statements: SqlStatement[] = [];

	return withIsolatedBoundDatabase(
		'b1_keysetpage',
		{
			observe: (statement) => statements.push(statement),
			definition: {
				default: 'test',

				models: [VisibleModel, ChildModel, ParentModel],
			},
		},
		async (database) => {
			const db = {
				unsafe: <T>(text: string, params: readonly unknown[] = []) =>
					database.execute<T>({ text, params }),
			};

			await db.unsafe(
				'CREATE TABLE keyset_rows (id INTEGER PRIMARY KEY,stamp TEXT,active INTEGER,label TEXT,score DOUBLE PRECISION,deleted_at TEXT,hidden_at TEXT)',
			);
			await db.unsafe(
				"INSERT INTO keyset_rows (id,stamp,active,label,score,deleted_at) VALUES (10,'2030-01-01 00:00:00.000001',1,'a',1.0000000000000002,NULL),(2,'2030-01-01 00:00:00.000002',1,'b',1.0000000000000004,NULL),(8,'2030-01-01 00:00:00.000002',1,'c',2,NULL),(1,'2030-01-02',0,'hidden',3,NULL),(3,'2030-01-03',1,'deleted',4,'2030-01-04')",
			);
			await db.unsafe("UPDATE keyset_rows SET hidden_at = '2030-01-05' WHERE id IN (1, 3)");
			await work({
				statements,
				pageQuery: database.table(table),
				db,
				Visible: database.model(VisibleModel),
				Parent: database.model(ParentModel),
				collisionQuery: database.table(collisionTable),
			});
		},
	);
}

function test(name: string, work: Parameters<typeof withFixture>[0]) {
	bunTest(name, () => withFixture(work));
}

test('timestamp ties and nonmonotonic IDs traverse without skipping or repeating', async ({
	pageQuery,
}) => {
	let cursor: KeysetCursor | undefined;

	const ids: number[] = [];

	do {
		const page = await pageQuery.clone().keysetPaginate({
			perPage: 1,
			orderBy: order,
			cursor,
		});

		ids.push(...page.data.map((r) => r.id));
		expect(Object.keys(page.data[0] ?? {}).some((k) => k.startsWith('__strata'))).toBe(false);
		cursor = page.meta.next_cursor ?? undefined;
	} while (cursor);

	expect(ids).toEqual([1, 8, 2, 10]);
	const empty = await pageQuery
		.clone()
		.where({ id: 999 })
		.keysetPaginate({ perPage: 2, orderBy: order });

	expect(empty.meta.has_more).toBe(false);
	expect(empty.meta.next_cursor).toBeNull();
	expect(empty.data).toEqual([]);
});

test('directions are those of orderBy, and ascending when omitted', async ({ pageQuery }) => {
	const orderBy = [{ column: 'stamp', direction: 'DESC' }, { column: 'id' }] as const;

	const first = await pageQuery.clone().keysetPaginate({ perPage: 2, orderBy });

	const rest = await pageQuery.clone().keysetPaginate({
		perPage: 10,
		orderBy,
		cursor: requireCursor(first.meta.next_cursor),
	});

	expect([...first.data, ...rest.data].map((r) => r.id)).toEqual([1, 2, 8, 10]);
	expect(first.meta.next_cursor?.order).toEqual([
		{ column: 'stamp', direction: 'desc' },
		{ column: 'id', direction: 'asc' },
	]);
	await expect(
		pageQuery.clone().keysetPaginate({
			perPage: 2,
			// Untyped input, such as a request parameter.
			orderBy: JSON.parse('[{"column":"id","direction":"up"}]'),
		}),
	).rejects.toThrow('Invalid ordering direction');
});

test('mixed directions and DOUBLE PRECISION cursor precision preserve adjacent doubles', async ({
	pageQuery,
}) => {
	const mixed = [
		{ column: 'stamp', direction: 'desc' },
		{ column: 'id', direction: 'asc' },
	] as const;

	expect(
		(await pageQuery.keysetPaginate({ perPage: 10, orderBy: mixed })).data.map((r) => r.id),
	).toEqual([1, 2, 8, 10]);
	const orderBy = [
		{ column: 'score', direction: 'asc' },
		{ column: 'id', direction: 'asc' },
	] as const;

	const first = await pageQuery.clone().keysetPaginate({ perPage: 1, orderBy });

	const next = await pageQuery.clone().keysetPaginate({
		perPage: 1,
		orderBy,
		cursor: requireCursor(first.meta.next_cursor),
	});

	expect(first.data[0]?.id).toBe(10);
	expect(next.data[0]?.id).toBe(2);
});

test('boundary survives deletion, excludes new rows before it and includes rows after it', async ({
	pageQuery,
	db,
}) => {
	const first = await pageQuery
		.clone()
		.where({ active: 1 })
		.keysetPaginate({ perPage: 1, orderBy: order });

	await db.unsafe('DELETE FROM keyset_rows WHERE id=8');
	await db.unsafe(
		"INSERT INTO keyset_rows (id,stamp,active,label,score,deleted_at) VALUES (9,'2031-01-01',1,'new-before',5,NULL),(11,'2029-01-01',1,'new-after',6,NULL)",
	);
	const page = await pageQuery
		.clone()
		.where({ active: 1 })
		.keysetPaginate({
			perPage: 10,
			orderBy: order,
			cursor: JSON.parse(JSON.stringify(first.meta.next_cursor)),
		});

	expect(page.data.map((r) => r.id)).toEqual([2, 10, 11]);
});

test('model/global/caller OR scopes intersect the cursor; projections stay partial', async ({
	Visible,
	pageQuery,
}) => {
	const first = await Visible.query()
		.where((q) => q.where({ label: 'a' }).orWhere({ label: 'b' }).orWhere({ label: 'hidden' }))
		.keysetPaginate({ perPage: 1, orderBy: order });

	expect(first.data.map((r) => r.get('id'))).toEqual([2]);
	const page = await Visible.query()
		.where((q) => q.where({ label: 'a' }).orWhere({ label: 'hidden' }))
		.select('label')
		.keysetPaginate({ perPage: 1, orderBy: order, cursor: requireCursor(first.meta.next_cursor) });

	expect(page.data).toEqual([{ label: 'a' }]);
	expect(
		(await Visible.keysetPaginate({ perPage: 10, orderBy: order })).data.map((r) => r.get('id')),
	).toEqual([8, 2, 10]);
	expect(
		(await pageQuery.clone().withTrashed().keysetPaginate({ perPage: 10, orderBy: order })).data[0]
			?.id,
	).toBe(3);
	const projected = await pageQuery.clone().projectKeyset(['label'], {
		perPage: 1,
		orderBy: order,
	});

	expect(projected.data).toEqual([{ label: 'hidden' }]);
});

test('invalid options and cursor shapes fail before database access', async ({ pageQuery }) => {
	const valid = requireCursor(
		(await pageQuery.keysetPaginate({ perPage: 1, orderBy: order })).meta.next_cursor,
	);

	for (const options of [
		{ perPage: 0, orderBy: order },
		{ perPage: 1001, orderBy: order },
		{ perPage: 1.5, orderBy: order },
		{ perPage: 1, orderBy: [] },
		{ perPage: 1, orderBy: [{ column: 'stamp', direction: 'desc' }] },
		{
			perPage: 1,
			orderBy: [
				{ column: 'unknown', direction: 'desc' },
				{ column: 'id', direction: 'desc' },
			],
		},
		{
			perPage: 1,
			orderBy: [
				{ column: 'id', direction: 'asc' },
				{ column: 'id', direction: 'asc' },
			],
		},
		{ perPage: 1, orderBy: [{ column: 'id', direction: 'wrong' }] },
		...[
			null,
			{},
			{ ...valid, version: 2 },
			{ ...valid, values: [] },
			{ ...valid, values: [1, '1'] },
			{ ...valid, values: ['x'.repeat(4097), '1'] },
			{ ...valid, values: Array(2) },
			{
				...valid,
				order: [
					{ column: 'stamp', direction: 'asc' },
					{ column: 'id', direction: 'desc' },
				],
			},
		].map((cursor) => ({ perPage: 1, orderBy: order, cursor })),
	]) {
		await expect(pageQuery.keysetPaginate(options as never)).rejects.toThrow();
	}

	await expect(
		pageQuery.clone().offset(1).keysetPaginate({ perPage: 1, orderBy: order }),
	).rejects.toThrow();
	await expect(
		pageQuery.clone().limit(1).keysetPaginate({ perPage: 1, orderBy: order }),
	).rejects.toThrow();
	await expect(
		pageQuery.clone().groupBy('active').keysetPaginate({ perPage: 1, orderBy: order }),
	).rejects.toThrow();
	await expect(
		pageQuery.clone().projectKeyset([], { perPage: 1, orderBy: order }),
	).rejects.toThrow();
	await expect(
		pageQuery.clone().projectKeyset(['unknown'] as never, { perPage: 1, orderBy: order }),
	).rejects.toThrow();
});

test('hostile cursor values are bound; a NULL key and an oversized value fail explicitly', async ({
	pageQuery,
	Visible,
	db,
}) => {
	const cursor = requireCursor(
		(await pageQuery.keysetPaginate({ perPage: 1, orderBy: order })).meta.next_cursor,
	);

	await pageQuery.keysetPaginate({
		perPage: 1,
		orderBy: order,
		cursor: { ...cursor, values: ["' OR 1=1 --", '1'] },
	});
	expect(await pageQuery.count()).toBe(4);
	await expect(
		pageQuery.keysetPaginate({
			perPage: 1,
			orderBy: order,
			cursor: { ...cursor, values: ['2030-01-01', null] },
		}),
	).rejects.toThrow('Invalid keyset cursor');
	// The model declares that stamp holds no NULL.
	await expect(
		Visible.query().keysetPaginate({
			perPage: 1,
			orderBy: order,
			cursor: { ...cursor, values: [null, '1'] },
		}),
	).rejects.toThrow('Invalid keyset cursor');
	await db.unsafe('UPDATE keyset_rows SET stamp=$1 WHERE id=1', ['x'.repeat(4097)]);
	await expect(pageQuery.keysetPaginate({ perPage: 1, orderBy: order })).rejects.toThrow('bounded');
});

test('model pages eager-load visible relations and honor the maximum page size', async ({
	Parent,
}) => {
	const page = await Parent.query()
		.with('children')
		.keysetPaginate({ perPage: 1000, orderBy: order });

	expect(page.data.map((r) => r.get('id'))).toEqual([1, 8, 2, 10]);
	const parent = page.data.find((r) => r.get('id') === 1);

	expect(
		parent
			?.loaded<Array<{ id: number }>>('children')
			?.map((r) => r.id)
			.sort((a, b) => a - b),
	).toEqual([2, 8, 10]);
	expect(page.meta.next_cursor).toBeNull();
});

test('reserved cursor aliases are rejected case-insensitively', async ({
	pageQuery,
	collisionQuery,
}) => {
	await expect(
		collisionQuery.keysetPaginate({
			perPage: 1,
			orderBy: [{ column: 'id', direction: 'asc' }],
		}),
	).rejects.toThrow('reserved');
	await expect(
		pageQuery
			.clone()
			.withSubqueryCount('__STRATA_KEYSET_0', 'SELECT 1')
			.keysetPaginate({ perPage: 1, orderBy: order }),
	).rejects.toThrow('reserved');
});

test('three-column mixed ordering compares every equal prefix', async ({ pageQuery, db }) => {
	await db.unsafe(
		"INSERT INTO keyset_rows (id,stamp,active,label,score,deleted_at) VALUES (12,'2030-01-01',1,'tie',2,NULL)",
	);
	const orderBy = [
		{ column: 'active', direction: 'asc' },
		{ column: 'score', direction: 'asc' },
		{ column: 'id', direction: 'desc' },
	] as const;

	const ids: number[] = [];

	let cursor: KeysetCursor | undefined;

	do {
		const page = await pageQuery.clone().keysetPaginate({ perPage: 1, orderBy, cursor });

		ids.push(...page.data.map((r) => r.id));
		cursor = page.meta.next_cursor ?? undefined;
	} while (cursor);

	expect(ids).toEqual([1, 10, 2, 12, 8]);
});

test('offset bounds reject before SQL through table and model entry points', async ({
	pageQuery,
	Visible,
	statements,
}) => {
	for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '2', null]) {
		for (const options of [
			{ page: value, perPage: 1 },
			{ page: 1, perPage: value },
		]) {
			for (const run of [
				() => pageQuery.paginate(options as never),
				() => pageQuery.clone().paginate(options as never),
				() => Visible.query().paginate(options as never),
			]) {
				statements.length = 0;
				await expect(run()).rejects.toBeInstanceOf(RangeError);
				expect(statements).toEqual([]);
			}
		}
	}

	for (const options of [
		{ page: 1, perPage: 1001 },
		{ page: Number.MAX_SAFE_INTEGER, perPage: 2 },
		{ page: Number.MAX_SAFE_INTEGER, perPage: 1000 },
	]) {
		statements.length = 0;
		await expect(pageQuery.paginate(options)).rejects.toBeInstanceOf(RangeError);
		expect(statements).toEqual([]);
	}
});

test('offset page bounds retain scoped results, empty metadata and explicit SQL offsets', async ({
	pageQuery,
	Visible,
	statements,
}) => {
	statements.length = 0;
	const result = await Visible.query().orderBy({ id: 'asc' }).paginate({ page: 2, perPage: 1 });

	expect(result.data.map((row) => row.get('id'))).toEqual([8]);
	expect(result.meta).toEqual({ page: 2, per_page: 1, total: 3, last_page: 3 });
	expect(statements).toHaveLength(2);
	expect(statements[0]?.text).toContain('COUNT(');
	expect(statements[1]?.text).toContain('LIMIT 1 OFFSET 1');
	expect(statements[1]?.text).toContain('IS NULL');

	statements.length = 0;
	const empty = await pageQuery.clone().where({ id: -1 }).paginate({ page: 4, perPage: 1000 });

	expect(empty).toMatchObject({
		data: [],
		meta: { page: 4, per_page: 1000, total: 0, last_page: 1 },
	});
	expect(statements).toHaveLength(1);
});

test('cursor metadata names scalar, compound and projected input boundaries', async ({
	pageQuery,
	Visible,
}) => {
	const first = await pageQuery.clone().orderBy({ id: 'asc' }).cursorPaginate({ perPage: 1 });

	expect(first.meta.current_cursor).toBeNull();
	expect(first.meta).not.toHaveProperty('prev_cursor');
	const scalar = await Visible.cursorPaginate({ perPage: 1, cursor: 2 });

	expect(scalar.meta.current_cursor).toBe(2);
	expect(scalar.data.map((row) => row.get('id'))).toEqual([8]);
	const compoundFirst = await pageQuery.keysetPaginate({ perPage: 1, orderBy: order });

	const cursor = requireCursor(compoundFirst.meta.next_cursor);

	const compound = await pageQuery.keysetPaginate({ perPage: 1, orderBy: order, cursor });

	expect(compound.meta.current_cursor).toEqual(cursor);
	expect(compound.meta).not.toHaveProperty('prev_cursor');
	expect(compound.data.map((row) => row.id)).toEqual([8]);
	const projected = await pageQuery.clone().projectKeyset(['label'], {
		perPage: 1,
		orderBy: order,
		cursor,
	});

	expect(projected.meta.current_cursor).toEqual(cursor);
	expect(projected.data).toEqual([{ label: 'c' }]);
	const empty = await pageQuery.clone().where({ id: -1 }).keysetPaginate({
		perPage: 1,
		orderBy: order,
		cursor,
	});

	expect(empty.meta.current_cursor).toEqual(cursor);
	expect(empty.meta.next_cursor).toBeNull();
});

test('projection page inputs cannot replace a captured filter or soft-delete scope', async ({
	pageQuery,
}) => {
	const options = { perPage: 5, orderBy: order, where: {}, whereNodes: [], withTrashed: true };

	const page = await pageQuery.where({ active: 1 }).projectKeyset(['id'], options);

	expect(page.data).toEqual([{ id: 8 }, { id: 2 }, { id: 10 }]);
});

test('columns that hold no NULL are compared as one row, without a NULL branch', async ({
	Visible,
	statements,
}) => {
	const walked: number[] = [];

	statements.length = 0;
	await Visible.query()
		.orderBy({ score: 'asc', active: 'asc' })
		.chunk(2, async (rows) => {
			walked.push(...rows.map((row) => row.get('id')));
		});

	expect(walked).toEqual([10, 2, 8]);
	// The short second batch ends the walk: no read for NULLs follows it.
	expect(statements).toHaveLength(2);
	expect(statements[1]?.text).toContain(
		'("keyset_rows"."score", "keyset_rows"."active", "keyset_rows"."id") >',
	);
});

test('a NULL in a column declared without one fails the page that reads it', async ({
	Visible,
	db,
}) => {
	await db.unsafe('UPDATE keyset_rows SET stamp = NULL WHERE id = 8');

	await expect(Visible.query().keysetPaginate({ perPage: 1, orderBy: order })).rejects.toThrow(
		'Keyset column stamp is declared without NULL, but a row of keyset_rows holds one.',
	);
});
