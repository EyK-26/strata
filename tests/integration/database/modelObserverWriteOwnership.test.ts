import { expect, test } from 'bun:test';

import { valueService } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import { type ModelObserver, modelObserverEffects } from '#core/database/definitions';
import { defineModel, field } from '#core/database/model';
import { defineTable } from '#core/database/table';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

type Row = { id: number; reference: string; status: string };

class Entity extends defineModel({
	table: 'immutable_writes',
	fields: { id: field.number(), reference: field.string(), status: field.string() },
}) {
	static $guarded = [];
	static $timestamps = false;
}

for (const forced of [false, true]) {
	test(`create keeps the supplied records (${forced ? 'forced' : 'ordinary'} fields)`, async () => {
		const table = defineTable<Row, 'id'>({
			name: 'immutable_writes',
			primaryKey: 'id',
			columns: ['id', 'reference', 'status'],
		});

		const Observer = createServiceToken<ModelObserver<Entity>>('immutable-observer');

		await withIsolatedBoundDatabase(
			'b1_observerown',
			{
				definition: {
					default: 'main',

					models: [Entity],
					modelEffects: [modelObserverEffects(Entity, Observer)],
				},
				services: [
					valueService(Observer, {
						creating: (model) => {
							model.mergeAttributes(forced ? { reference: 'edited' } : { status: 'edited' });
						},
					}),
				],
			},
			async (db) => {
				await db.execute({
					text: 'CREATE TABLE immutable_writes(id SERIAL PRIMARY KEY,reference TEXT,status TEXT)',
					params: [],
				});
				const values = Object.freeze({ reference: 'input', status: 'initial' });

				const trusted = Object.freeze(forced ? { status: 'trusted' } : {});

				const item = await db.model(Entity).create(values, trusted);

				const stored = await db.table(table).findByIdOrThrow(item.id);

				// Observer edits and the priority of trusted fields are resolved in the stored row.
				expect(stored.reference).toBe(forced ? 'edited' : 'input');
				expect(stored.status).toBe(forced ? 'trusted' : 'edited');
			},
		);
	});
}
