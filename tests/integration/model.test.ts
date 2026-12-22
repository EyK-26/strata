import { describe, expect, test } from 'bun:test';

import type { BoundModel } from '@getstrata/core/database/definitions';
import { RecordNotFoundError } from '@getstrata/core/database/errors';
import { defineModel, Model } from '@getstrata/core/database/model';
import { belongsTo, hasMany } from '@getstrata/core/database/relationships';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { defineTable } from '@getstrata/core/database/table';

import type { TableQuery } from '../../src/core/database/tableQuery';
import { withBoundDatabase } from '../helpers/boundTableHarness';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

interface Widget {
	id: number;
	name: string;
}

interface WidgetTag {
	id: number;
	widget_id: number;
	label: string;
}

const widgetTable = defineTable<Widget, 'id'>({
	name: 'widgets',
	primaryKey: 'id',
	columns: ['id', 'name'],
});

const tagTable = defineTable<WidgetTag, 'id'>({
	name: 'widget_tags',
	primaryKey: 'id',
	columns: ['id', 'widget_id', 'label'],
});

const widgetConnection = {
	async unsafe<T>(query: string, params: readonly unknown[] = []) {
		if (query.includes('"widget_tags"')) {
			return [{ id: 10, widget_id: 1, label: 'sale' }] as T[];
		}

		if (query.includes('WHERE') && query.includes(`"widgets"."id"`)) {
			const id = Number(params[0]);

			if (id === 1) {
				return [{ id: 1, name: 'Alpha' }] as T[];
			}

			return [] as T[];
		}

		if (query.includes('ORDER BY')) {
			return [
				{ id: 1, name: 'Alpha' },
				{ id: 2, name: 'Beta' },
			] as T[];
		}

		throw new Error(`Unexpected query: ${query}`);
	},
};

class WidgetModelBase extends Model<Widget, 'id'> {
	label(): string {
		return this.get('name').toUpperCase();
	}
}

class WidgetTagModel extends Model<WidgetTag, 'id'> {}

class TinyModel extends Model<Widget, 'id'> {}

const WidgetDefinition = defineModel({
	name: 'Widget',
	table: widgetTable,
	dependencies: [],
	attributes: {},
	construct: (state, binding) => new WidgetModelBase(state, binding),
});

const TagDefinition = defineModel({
	name: 'Tag',
	table: tagTable,
	dependencies: [],
	attributes: {},
	construct: (state, binding) => new WidgetTagModel(state, binding),
});

const TinyDefinition = defineModel({
	name: 'Tiny',
	table: widgetTable,
	dependencies: [],
	attributes: {},
	construct: (state, binding) => new TinyModel(state, binding),
});

const MissingDefinition = defineModel({
	name: 'Missing',
	table: widgetTable,
	dependencies: [],
	attributes: {},
	construct: (state, binding) => new WidgetModelBase(state, binding),
});

async function withModels(
	work: (context: {
		WidgetModel: BoundModel<Widget, 'id', WidgetModelBase>;
		TagModel: BoundModel<WidgetTag, 'id', WidgetTagModel>;
		Tiny: BoundModel<Widget, 'id', TinyModel>;
		widgets: TableQuery<Widget, 'id'>;
		tags: TableQuery<WidgetTag, 'id'>;
		db: DatabaseSession;
	}) => Promise<void>,
) {
	await withBoundDatabase(
		{
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },
				models: [WidgetDefinition, TagDefinition, TinyDefinition],
			},
			connection: widgetConnection,
		},
		async (db) =>
			work({
				WidgetModel: db.model(WidgetDefinition),
				TagModel: db.model(TagDefinition),
				Tiny: db.model(TinyDefinition),
				widgets: db.table(widgetTable),
				tags: db.table(tagTable),
				db,
			}),
	);
}

const widgetHasTags = hasMany<Widget, WidgetTag, 'id', 'widget_id'>({
	name: 'tags',
	localKey: 'id',
	foreignKey: 'widget_id',
});

const widgetBelongsToTag = belongsTo<WidgetTag, Widget, 'widget_id', 'id'>({
	name: 'widget',
	foreignKey: 'widget_id',
	ownerKey: 'id',
});

describe('Model', () => {
	test('find returns a model instance when a record exists', async () => {
		await withModels(async ({ WidgetModel }) => {
			const widget = await WidgetModel.find(1);

			expect(widget?.get('name')).toBe('Alpha');
			expect(widget?.id).toBe(1);
			expect(widget?.label()).toBe('ALPHA');
			expect(widget).toBeInstanceOf(WidgetModelBase);
		});
	});

	test('findOrFail throws RecordNotFoundError when a record is missing', async () => {
		await expect(
			withModels(async ({ WidgetModel }) => {
				await WidgetModel.findOrFail(99);
			}),
		).rejects.toThrow(RecordNotFoundError);
	});

	test('both findOrFail entry points expose neutral misses and preserve custom errors', async () => {
		await withModels(async ({ WidgetModel }) => {
			for (const model of [WidgetModel, WidgetModel.query()]) {
				let missing: unknown;

				try {
					await model.findOrFail(99);
				} catch (error) {
					missing = error;
				}
				expect(missing).toBeInstanceOf(RecordNotFoundError);
				expect(missing).not.toHaveProperty('status');
				expect((missing as Error).message).toContain('99 not found.');
				const custom = new Error('custom absence');

				let received: unknown;

				await expect(
					model.findOrFail(99, (id) => {
						received = id;

						return custom;
					}),
				).rejects.toBe(custom);
				expect(received).toBe(99);
			}
		});
	});

	test('ordered reads map table rows to model instances', async () => {
		await withModels(async ({ WidgetModel }) => {
			const widgets = await WidgetModel.query().orderBy({ name: 'asc' }).get();

			expect(widgets).toHaveLength(2);
			expect(widgets[0]?.toObject()).toEqual({ id: 1, name: 'Alpha' });
		});
	});

	test('firstWhere returns the first matching model', async () => {
		await withModels(async ({ WidgetModel }) => {
			const widget = await WidgetModel.firstWhere({ id: 1 });

			expect(widget?.id).toBe(1);
		});
	});

	test('explicit model selection hydrates the registered class and table selection returns rows', async () => {
		await withModels(async ({ WidgetModel, widgets }) => {
			const model = await WidgetModel.findOrFail(1);

			expect(model).toBeInstanceOf(WidgetModelBase);
			expect(model.label()).toBe('ALPHA');
			expect(await widgets.findById(1)).toEqual({ id: 1, name: 'Alpha' });
		});
	});

	test('throws when model definition is not registered', async () => {
		await withModels(async ({ db }) => {
			expect(() => db.model(MissingDefinition)).toThrow();
		});
	});

	test('mergeAttributes updates the underlying record', async () => {
		await withModels(async ({ WidgetModel }) => {
			const widget = await WidgetModel.find(1);

			if (!widget) {
				throw new Error('expected widget');
			}

			widget.mergeAttributes({ name: 'Renamed' });
			expect(widget.toObject().name).toBe('Renamed');
		});
	});

	test('loadHasMany attaches related records', async () => {
		await withModels(async ({ WidgetModel, tags }) => {
			const widget = await WidgetModel.find(1);

			if (!widget) {
				throw new Error('expected widget');
			}

			const loaded = await widget.loadHasMany('tags', widgetHasTags, tags);

			expect(loaded.tags).toEqual([{ id: 10, widget_id: 1, label: 'sale' }]);
		});
	});

	test('loadBelongsTo attaches the parent record', async () => {
		await withModels(async ({ TagModel, widgets }) => {
			const tagRecord = { id: 10, widget_id: 1, label: 'sale' };

			const tagModel = TagModel.hydrate(tagRecord);

			const loaded = await tagModel.loadBelongsTo('widget', widgetBelongsToTag, widgets);

			expect(loaded.widget).toEqual({ id: 1, name: 'Alpha' });
		});
	});

	test('default primaryKey uses the table primary key', async () => {
		await withModels(async ({ Tiny }) => {
			const model = Tiny.hydrate({ id: 1, name: 'Broken' });

			expect(model.id).toBe(1);
		});
	});
});
