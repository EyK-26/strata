import { expect, test } from 'bun:test';

import { DB } from '#core/database/model';
import { defineModel, field } from '#core/database/modelAuthoring';
import { op } from '#core/database/queryExpression';
import { defineTable } from '#core/database/table';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

type ItemRow = {
	sku: string;
	title: string;
	category_id: number | null;
	metadata: { gt: number } | null;
	deleted_at: Date | string | null;
};

const itemTable = defineTable<ItemRow, 'sku'>({
	name: 'static_items',
	primaryKey: 'sku',
	columns: ['sku', 'title', 'category_id', 'metadata', 'deleted_at'],
});

class StaticCategory extends defineModel({
	table: 'static_categories',
	fields: { id: field.number(), name: field.string() },
}) {}

class StaticItem extends defineModel({
	table: 'static_items',
	fields: {
		sku: field.string(),
		title: field.string(),
		category_id: field.number().nullable(),
		metadata: field.json<{ gt: number }>().nullable(),
		deleted_at: field.timestamp().nullable(),
	},
	primaryKey: 'sku',
	softDeletes: true,
}) {
	static $timestamps = false;
	static $fillable = ['sku', 'title', 'category_id', 'metadata'] as const;
	category() {
		return this.belongsTo(StaticCategory, 'category_id');
	}

	label() {
		return this.get('title').toUpperCase();
	}
}

test('static model operations hydrate subclasses and use the selected table and transaction', async () => {
	await withIsolatedBoundDatabase(
		'model_statics',
		{ definition: { models: [StaticCategory, StaticItem] } },
		async (database) => {
			await database.execute({
				text: 'CREATE TABLE static_categories (id INTEGER PRIMARY KEY, name TEXT NOT NULL)',
				params: [],
			});
			await database.execute({
				text: 'INSERT INTO static_categories VALUES (1, $1)',
				params: ['Music'],
			});
			await database.execute({
				text: 'CREATE TABLE static_items (sku TEXT PRIMARY KEY, title TEXT NOT NULL, category_id INTEGER REFERENCES static_categories(id), metadata JSONB, deleted_at TIMESTAMPTZ)',
				params: [],
			});
			expect(() => DB.table(itemTable)).toThrow('Queries require an active model scope');
			await DB.run(database, async () => {
				expect(await StaticItem.exists()).toBe(false);
				const draft = await StaticItem.firstOrNew(
					{ sku: 'album', category_id: null },
					{ title: 'Draft', metadata: { gt: 1 } },
				);

				expect(draft).toBeInstanceOf(StaticItem);
				expect(draft.$exists).toBe(false);
				expect(draft.get('category_id')).toBeNull();
				expect(draft.get('metadata')).toEqual({ gt: 1 });
				expect(await StaticItem.find('album')).toBeNull();

				const created = await StaticItem.firstOrCreate(
					{ sku: 'album', category_id: 1 },
					{ title: 'Vinyl', metadata: { gt: 2 } },
				);

				expect(created.label()).toBe('VINYL');
				expect(created.get('category_id')).toBe(1);
				expect((await StaticItem.firstWhere({ metadata: op({ json: { gt: 2 } }) }))?.id).toBe(
					'album',
				);
				expect((await StaticItem.firstOrNew({ sku: 'album' }, { title: 'Ignored' })).label()).toBe(
					'VINYL',
				);
				expect(
					(await StaticItem.firstOrCreate({ sku: 'album' }, { title: 'Ignored' })).label(),
				).toBe('VINYL');

				const updated = await StaticItem.updateOrCreate({ sku: 'album' }, { title: 'Remaster' });

				expect(updated.label()).toBe('REMASTER');
				// A value that was not given leaves the one to match.
				const partly = { sku: undefined, title: 'Partly' };

				expect((await StaticItem.firstOrNew({ sku: 'new' }, partly)).get('sku')).toBe('new');
				for (const method of ['firstOrCreate', 'updateOrCreate'] as const) {
					expect((await StaticItem[method]({ sku: method }, partly)).id).toBe(method);
				}

				await database.execute({
					text: "DELETE FROM static_items WHERE title = 'Partly'",
					params: [],
				});
				expect(
					await StaticItem.insertMany([{ sku: 'poster', title: 'Poster', category_id: null }]),
				).toBe(1);
				expect(await StaticItem.exists()).toBe(true);
				expect(await StaticItem.where({ sku: 'absent' }).exists()).toBe(false);
				const choices = StaticItem.where({ title: 'Remaster' })
					.orWhere({ title: 'Poster' })
					.with('category');

				expect(await choices.find('absent')).toBeNull();
				await expect(choices.findOrFail('absent')).rejects.toThrow('absent not found');
				expect((await choices.findOrFail('poster')).id).toBe('poster');
				expect((await choices.get()).map((item) => item.id).sort()).toEqual(['album', 'poster']);

				const matches = await StaticItem.whereHas('category', (query) =>
					query.where({ name: 'Music' }),
				).get();

				expect(matches.map((item) => item.id)).toEqual(['album']);
				expect(
					(await StaticItem.withCount('category', 'memberships').findOrFail('album')).data
						.memberships,
				).toBe(1);
				expect((await DB.table(itemTable).findById('poster'))?.title).toBe('Poster');

				const archived = await StaticItem.findOrFail('album');

				await archived.delete();
				expect(await StaticItem.find('album')).toBeNull();
				expect((await StaticItem.all()).map((item) => item.id)).toEqual(['poster']);
				expect((await StaticItem.onlyTrashed().findOrFail('album')).id).toBe('album');
				expect(await StaticItem.withTrashed().count()).toBe(2);

				await DB.transaction(
					async (tx) => {
						expect(
							await tx.execute({
								text: "SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only",
								params: [],
							}),
						).toEqual([{ isolation: 'repeatable read', read_only: 'on' }]);
						expect(await DB.table(itemTable).where({ sku: 'album' }).exists()).toBe(true);
						await expect(DB.transaction(() => undefined, { readOnly: true })).rejects.toThrow(
							'Transaction options require a root transaction.',
						);
						expect(await DB.transaction(() => StaticItem.count())).toBe(1);
					},
					{ isolation: 'repeatable read', readOnly: true },
				);
			});
		},
	);
});

async function seedItem(execute: (text: string) => Promise<unknown>) {
	await execute(
		'CREATE TABLE static_items (sku TEXT PRIMARY KEY, title TEXT NOT NULL, category_id INTEGER, metadata JSONB, deleted_at TIMESTAMPTZ)',
	);
	await execute(
		"INSERT INTO static_items (sku, title) VALUES ('album', 'Vinyl'), ('book', 'Atlas')",
	);
}

test.each(['all', 'firstWhere'] as const)(
	'%s rejects extra arguments before executing SQL',
	async (method) => {
		const statements: string[] = [];

		await withIsolatedBoundDatabase(
			'model_terminal_args',
			{
				definition: { models: [StaticItem] },
				observe: ({ text }) => statements.push(text),
			},
			async (database) => {
				await seedItem((text) => database.execute({ text, params: [] }));
				statements.length = 0;
				const bound = database.model(StaticItem);

				await DB.run(database, async () => {
					const args = method === 'all' ? [] : [{ sku: 'album' }];

					const options = { offset: 1, onlyTrashed: true };

					for (const model of [bound, StaticItem]) {
						for (const extra of [options, undefined]) {
							await expect(Reflect.apply(model[method], model, [...args, extra])).rejects.toThrow(
								'Use the query builder',
							);
						}
					}

					expect(statements).toEqual([]);
				});
			},
		);
	},
);

test.each(['firstOrNew', 'firstOrCreate', 'updateOrCreate'] as const)(
	'%s rejects invalid matching values before executing SQL',
	async (method) => {
		const statements: string[] = [];

		await withIsolatedBoundDatabase(
			'model_match_args',
			{
				definition: { models: [StaticItem] },
				observe: ({ text }) => statements.push(text),
			},
			async (database) => {
				await seedItem((text) => database.execute({ text, params: [] }));
				statements.length = 0;
				const bound = database.model(StaticItem);

				await DB.run(database, async () => {
					for (const model of [bound, StaticItem]) {
						for (const value of [
							op({ eq: 'album' }),
							op({ ne: 'album' }),
							{ eq: 'album' },
							['album'],
							undefined,
						]) {
							await expect(
								Reflect.apply(model[method], model, [{ sku: value }, { title: 'Vinyl' }]),
							).rejects.toThrow('Match value for sku must be a scalar');
						}

						await expect(
							Reflect.apply(model[method], model, [{ 'static_items.sku': 'album' }]),
						).rejects.toThrow('Match key must be a model column');
						await expect(
							Reflect.apply(model[method], model, [{ [Symbol('sku')]: 'album' }]),
						).rejects.toThrow('Match key must be a model column');
						await expect(
							Reflect.apply(model[method], model, [{ metadata: op({ json: { gt: 1 } }) }]),
						).rejects.toThrow('Match value for metadata must be a scalar');
						await expect(
							Reflect.apply(model[method], model, [{ category_id: Number.NaN }]),
						).rejects.toThrow('is not an exact number');
						await expect(
							Reflect.apply(model[method], model, [op({ eq: 'album' })]),
						).rejects.toThrow('WHERE filters require a plain object');
					}

					expect(statements).toEqual([]);
				});
			},
		);
	},
);

class Document extends defineModel({
	table: 'model_documents',
	fields: { id: field.number(), data: field.json<unknown>() },
}) {
	static $timestamps = false;
	static $fillable = ['id', 'data'] as const;
}

test('creation helpers require identity and never turn operator objects into stored JSON', async () => {
	const statements: string[] = [];

	await withIsolatedBoundDatabase(
		'model_match_writes',
		{
			definition: { models: [Document] },
			observe: ({ text }) => statements.push(text),
		},
		async (db) =>
			DB.run(db, async () => {
				await db.execute({
					text: 'CREATE TABLE model_documents (id INTEGER PRIMARY KEY, data JSONB)',
					params: [],
				});
				const literal = { gt: 1 };

				const data = [literal, { nested: literal }];

				await Document.firstOrCreate({ id: 1 }, { data });
				const saved = await Document.findOrFail(1);

				const bound = db.model(Document);

				const comparison = op({ gt: 1 });

				statements.length = 0;
				for (const source of [Document, bound]) {
					for (const name of ['firstOrNew', 'firstOrCreate', 'updateOrCreate'] as const) {
						await expect(
							Reflect.apply(source[name], source, [{}, { data: 'changed' }]),
						).rejects.toThrow('at least one');
						for (const value of [comparison, { nested: [comparison] }]) {
							for (const id of [1, 2]) {
								await expect(
									Reflect.apply(source[name], source, [{ id }, { data: value }]),
								).rejects.toThrow('Query expressions');
							}
						}
					}
				}

				await expect(saved.set('data', comparison).save()).rejects.toThrow('Query expressions');
				expect(() => Document.create({ id: 3, data: comparison })).toThrow('Query expressions');
				await expect(Document.insertMany([{ id: 4, data: [comparison] }])).rejects.toThrow(
					'Query expressions',
				);
				await expect(Document.where({ id: 1 }).update({ data: comparison })).rejects.toThrow(
					'Query expressions',
				);
				expect(statements).toEqual([]);
				expect((await Document.all()).map((row) => row.toObject())).toEqual([{ id: 1, data }]);
			}),
	);
});
