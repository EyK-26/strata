import { expect, test } from 'bun:test';

import type { ModelHooks } from '@getstrata/core/database/definitions';
import { DB, defineModel, field } from '@getstrata/core/database/model';
import { defineTable } from '@getstrata/core/database/table';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

type ItemRow = {
	sku: string;
	title: string;
	category_id: number | null;
	deleted_at: Date | string | null;
};

const itemTable = defineTable<ItemRow, 'sku'>({
	name: 'static_items',
	primaryKey: 'sku',
	columns: ['sku', 'title', 'category_id', 'deleted_at'],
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
		deleted_at: field.timestamp().nullable(),
	},
	primaryKey: 'sku',
	softDeletes: true,
}) {
	static $timestamps = false;
	static $fillable = ['sku', 'title', 'category_id'] as const;
	static $hooks = {
		transformWrite(_action, values) {
			return {
				...values,
				...(values.title === undefined ? {} : { title: values.title.trim() }),
			};
		},
	} satisfies ModelHooks<ItemRow, 'sku'>;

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
		{ definition: { default: 'main', models: [StaticCategory, StaticItem] } },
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
				text: 'CREATE TABLE static_items (sku TEXT PRIMARY KEY, title TEXT NOT NULL, category_id INTEGER REFERENCES static_categories(id), deleted_at TIMESTAMPTZ)',
				params: [],
			});
			expect(() => DB.table(itemTable)).toThrow('Queries require an active model scope');
			await DB.run(database, async () => {
				expect(await StaticItem.exists()).toBe(false);
				const draft = await StaticItem.firstOrNew({ sku: 'album' }, { title: ' Draft ' });

				expect(draft).toBeInstanceOf(StaticItem);
				expect(draft.$exists).toBe(false);
				expect(await StaticItem.find('album')).toBeNull();

				const created = await StaticItem.firstOrCreate(
					{ sku: 'album' },
					{ title: ' Vinyl ', category_id: 1 },
				);

				expect(created.label()).toBe('VINYL');
				expect((await StaticItem.firstWhere({ sku: 'album' }))?.id).toBe('album');
				expect(
					(await StaticItem.firstOrCreate({ sku: 'album' }, { title: 'Ignored' })).label(),
				).toBe('VINYL');

				const updated = await StaticItem.updateOrCreate({ sku: 'album' }, { title: ' Remaster ' });

				expect(updated.label()).toBe('REMASTER');
				expect(
					await StaticItem.insertMany([{ sku: 'poster', title: ' Poster ', category_id: null }]),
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
