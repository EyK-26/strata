import { describe, expect, test } from 'bun:test';

import type { BoundModel } from '#core/database/definitions';
import { RecordNotFoundError } from '#core/database/errors';
import { defineModel, field } from '#core/database/model';
import type { DatabaseSession } from '#core/database/session';
import { defineTable } from '#core/database/table';

import type { TableQuery } from '../../src/core/database/tableQuery';
import { withBoundDatabase } from '../helpers/boundTableHarness';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

interface Widget {
	id: number;
	name: string;
}

const widgetTable = defineTable<Widget, 'id'>({
	name: 'widgets',
	primaryKey: 'id',
	columns: ['id', 'name'],
});

const widgetConnection = {
	async unsafe<T>(query: string, params: readonly unknown[] = []) {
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

class WidgetModelBase extends defineModel({
	table: 'widgets',
	fields: { id: field.number(), name: field.string() },
}) {
	label(): string {
		return this.get('name').toUpperCase();
	}
}

class TinyModel extends defineModel({
	table: 'widgets',
	fields: { id: field.number(), name: field.string() },
}) {}

class Missing extends WidgetModelBase {}

async function withModels(
	work: (context: {
		WidgetModel: BoundModel<Widget, 'id', WidgetModelBase>;
		Tiny: BoundModel<Widget, 'id', TinyModel>;
		widgets: TableQuery<Widget, 'id'>;
		db: DatabaseSession;
	}) => Promise<void>,
) {
	await withBoundDatabase(
		{
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },
				models: [WidgetModelBase, TinyModel],
			},
			connection: widgetConnection,
		},
		async (db) =>
			work({
				WidgetModel: db.model(WidgetModelBase),
				Tiny: db.model(TinyModel),
				widgets: db.table(widgetTable),
				db,
			}),
	);
}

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
			expect(() => db.model(Missing)).toThrow();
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

	test('default primaryKey uses the table primary key', async () => {
		await withModels(async ({ Tiny }) => {
			const model = Tiny.hydrate({ id: 1, name: 'Broken' });

			expect(model.id).toBe(1);
		});
	});
});
