import { expect, test } from 'bun:test';

import { valueService } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { BaseRepository } from '@getstrata/core/database/baseRepository';
import {
	defineModel,
	defineRepository,
	type ModelObserver,
} from '@getstrata/core/database/definitions';
import { applyCasts, dehydrateValue, hydrateValue, Model } from '@getstrata/core/database/model';
import { defineTable } from '@getstrata/core/database/table';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

const values = [
	'plain text',
	'true',
	'123',
	'{"nested":true}',
	'"quoted"',
	{ nested: { count: 2 } },
	['true', 123, false],
	true,
	123,
	null,
];

test('JSON casts distinguish native values from explicitly encoded text', async () => {
	for (const value of values) {
		expect(hydrateValue(value, 'json')).toBe(value);
		expect(dehydrateValue(value, 'json')).toBe(value);
		const encoded = value === null ? null : JSON.stringify(value);

		expect(hydrateValue(encoded, 'json-text')).toEqual(value);
		expect(dehydrateValue(value, 'json-text')).toBe(encoded);
		const written = await applyCasts({ value }, { value: 'json' }, 'dehydrate');

		expect(applyCasts(written, { value: 'json' }, 'hydrate')).toEqual({ value });
	}

	expect(() => hydrateValue('not JSON', 'json-text')).toThrow();
	expect(hydrateValue('not JSON', 'json')).toBe('not JSON');
});

type Row = {
	id: number;
	json_value: unknown;
	jsonb_value: unknown;
	text_value: unknown;
};

class JsonEntry extends Model<Row, 'id'> {}

const Observer = createServiceToken<ModelObserver<JsonEntry>>('json-cast.observer');

const repository = defineRepository({
	name: 'json_cast_entries',
	table: defineTable<Row, 'id'>({
		name: 'json_cast_entries',
		primaryKey: 'id',
		columns: ['id', 'json_value', 'jsonb_value', 'text_value'],
	}),
	dependencies: [],
	create: (binding) => new BaseRepository(binding),
});

const definition = defineModel({
	name: 'JsonCastEntry',
	repository,
	dependencies: [],
	attributes: {
		guarded: [],
		timestamps: false,
		casts: { json_value: 'json', jsonb_value: 'json', text_value: 'json-text' },
	},
	observers: [Observer],
	construct: (state, binding) => new JsonEntry(state, binding),
});

test('PostgreSQL JSON and JSONB preserve scalar strings and native values through every model read', async () => {
	const observed: Array<{ json: unknown; jsonb: unknown; text: unknown }> = [];

	const observe = (entry: JsonEntry) => {
		observed.push(
			structuredClone({
				json: entry.get('json_value'),
				jsonb: entry.get('jsonb_value'),
				text: entry.get('text_value'),
			}),
		);
	};

	await withIsolatedBoundDatabase(
		'json_casts',
		{
			definition: {
				default: 'main',
				repositories: [repository],
				models: [definition],
			},
			services: [valueService(Observer, { saving: observe, creating: observe })],
		},
		async (db) => {
			await db.execute({
				text: 'CREATE TABLE json_cast_entries(id SERIAL PRIMARY KEY, json_value JSON, jsonb_value JSONB, text_value TEXT)',
				params: [],
			});
			const Entry = db.model(definition);

			for (const value of values) {
				const entry = await Entry.create({
					json_value: value,
					jsonb_value: value,
					text_value: value,
				});

				for (const current of [entry, await Entry.findOrFail(entry.id)]) {
					expect(current.get('json_value')).toEqual(value);
					expect(current.get('jsonb_value')).toEqual(value);
					expect(current.get('text_value')).toEqual(value);
				}

				expect(await Entry.where({ id: entry.id }).value('jsonb_value')).toEqual(value);
			}

			expect(observed).toEqual(
				values.flatMap((value) => [
					{ json: value, jsonb: value, text: value },
					{ json: value, jsonb: value, text: value },
				]),
			);
			const rows = await db.execute<Row>({
				text: 'SELECT * FROM json_cast_entries ORDER BY id',
				params: [],
			});

			expect(rows.map((row) => row.json_value)).toEqual(values);
			expect(rows.map((row) => row.jsonb_value)).toEqual(values);
			expect(rows.map((row) => row.text_value)).toEqual(
				values.map((value) => (value === null ? null : JSON.stringify(value))),
			);
			expect(await Entry.query().orderBy({ id: 'asc' }).pluck('jsonb_value')).toEqual(values);
			const fresh = Entry.newRecord({
				json_value: 'true',
				jsonb_value: '123',
				text_value: { plain: 'text-backed JSON' },
			});

			await fresh.save();
			fresh.set('json_value', '{"still":"a string"}').set('jsonb_value', { changed: true });
			await fresh.save();
			const saved = await Entry.findOrFail(fresh.id);

			expect(saved.get('json_value')).toBe('{"still":"a string"}');
			expect(saved.get('jsonb_value')).toEqual({ changed: true });
			expect(saved.get('text_value')).toEqual({ plain: 'text-backed JSON' });

			// Reproduce an older writer that passed serialized JSON to a native JSONB binding.
			const legacy = JSON.stringify({ nested: true });

			await db.execute({
				text: 'INSERT INTO json_cast_entries(id,jsonb_value,text_value) VALUES(100,to_jsonb($1::text),$1)',
				params: [legacy],
			});
			const historical = await Entry.findOrFail(100);

			expect(historical.get('jsonb_value')).toBe(legacy);
			expect(historical.get('text_value')).toEqual({ nested: true });
		},
	);
});
