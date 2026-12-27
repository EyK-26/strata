import { expect, test } from 'bun:test';

import { defineModel, field } from '#core/database/model';
import type { DatabaseSession } from '#core/database/session';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

class Line extends defineModel({
	table: 'bound_lines',
	fields: {
		id: field.number(),
		owner_code: field.nullable(field.string()),
		score: field.number(),
		deleted_at: field.nullable(field.timestamp()),
	},
	softDeletes: true,
}) {
	static $timestamps = false;
}

class Owner extends defineModel({
	table: 'bound_owners',
	fields: { id: field.number(), code: field.nullable(field.string()) },
}) {
	static $timestamps = false;

	lines() {
		return this.hasMany(Line, 'owner_code', 'code' as 'id').orderBy({ id: 'asc' });
	}

	best() {
		return this.hasMany(Line, 'owner_code', 'code' as 'id')
			.orderBy({ score: 'desc' })
			.limit(2);
	}
}

class Note extends defineModel({
	table: 'bound_notes',
	fields: { id: field.number(), owner_id: field.nullable(field.number()) },
}) {
	static $timestamps = false;

	owner() {
		return this.belongsTo(Owner, 'owner_id');
	}
}

async function withOwners(
	work: (database: DatabaseSession, statements: string[]) => Promise<void>,
) {
	const statements: string[] = [];

	await withIsolatedBoundDatabase(
		'relation_bounds',
		{
			definition: { default: 'main', models: [Owner, Line, Note] },
			observe: (statement) => statements.push(statement.text),
		},
		async (database) => {
			for (const text of [
				'CREATE TABLE bound_owners (id INTEGER PRIMARY KEY, code TEXT)',
				'CREATE TABLE bound_lines (id SERIAL PRIMARY KEY, owner_code TEXT, score INTEGER NOT NULL, deleted_at TIMESTAMPTZ)',
				'CREATE TABLE bound_notes (id INTEGER PRIMARY KEY, owner_id INTEGER)',
			]) {
				await database.execute({ text, params: [] });
			}

			await work(database, statements);
		},
	);
}

const ids = (owner: { loaded<T>(name: string): T | undefined }, name: string) =>
	owner.loaded<Array<{ id: unknown }>>(name)?.map((line) => line.id);

test('a limited eager relation keeps its best live rows for each owner, ties in key order', async () => {
	await withOwners(async (database, statements) => {
		await database.execute({
			text: "INSERT INTO bound_owners VALUES (1, 'a'), (2, 'b'), (3, 'c'), (4, NULL)",
			params: [],
		});
		await database.execute({
			text: `INSERT INTO bound_lines (id, owner_code, score, deleted_at) VALUES
				(1, 'a', 5, NULL), (2, 'a', 5, NULL), (3, 'a', 5, NULL), (4, 'a', 9, now()),
				(5, 'b', 1, NULL), (6, 'b', 7, NULL), (7, 'b', 7, NULL), (8, NULL, 100, NULL)`,
			params: [],
		});
		statements.length = 0;

		const owners = await database.model(Owner).query().orderBy({ id: 'asc' }).with('best').get();

		expect(owners.map((owner) => ids(owner, 'best'))).toEqual([[1, 2], [6, 7], [], []]);
		expect(statements).toHaveLength(2);
		expect(statements[1]).toContain('ROW_NUMBER()');
	});
});

test('rows with a NULL key belong to nobody, and an owner without a key has no rows', async () => {
	await withOwners(async (database) => {
		await database.execute({
			text: "INSERT INTO bound_owners VALUES (1, 'a'), (2, NULL)",
			params: [],
		});
		await database.execute({
			text: "INSERT INTO bound_lines (id, owner_code, score) VALUES (1, 'a', 1), (2, NULL, 1)",
			params: [],
		});
		await database.execute({
			text: 'INSERT INTO bound_notes VALUES (1, 1), (2, NULL)',
			params: [],
		});

		const owners = await database.model(Owner).query().orderBy({ id: 'asc' }).with('lines').get();

		expect(owners.map((owner) => ids(owner, 'lines'))).toEqual([[1], []]);

		const notes = await database.model(Note).query().orderBy({ id: 'asc' }).with('owner').get();

		expect(notes.map((note) => note.loaded<{ id: unknown }>('owner')?.id)).toEqual([1, undefined]);
	});
});

test('an eager load for more owners than one statement can bind reads them all', async () => {
	await withOwners(async (database, statements) => {
		const count = 66_000;

		await database.execute({
			text: `INSERT INTO bound_owners SELECT n, n::text FROM generate_series(1, ${count}) AS n`,
			params: [],
		});
		await database.execute({
			text: `INSERT INTO bound_lines (owner_code, score) SELECT n::text, n FROM generate_series(1, ${count}) AS n`,
			params: [],
		});
		statements.length = 0;

		const owners = await database.model(Owner).query().with('lines', 'best').get();

		expect(owners).toHaveLength(count);
		expect(owners.every((owner) => ids(owner, 'lines')?.length === 1)).toBe(true);
		expect(owners.every((owner) => ids(owner, 'best')?.length === 1)).toBe(true);
		expect(statements).toHaveLength(3);
	});
}, 60_000);
