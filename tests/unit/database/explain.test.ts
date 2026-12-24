import { expect, test } from 'bun:test';

import { defineModel, field, modelColumns } from '@getstrata/core/database/model';
import { defineTable } from '@getstrata/core/database/table';

import { withTables } from '../../helpers/boundTableHarness';

const table = defineTable<{ id: number; owner: string }, 'id'>({
	name: 'stock',
	primaryKey: 'id',
	columns: ['id', 'owner'],
});

test('explain sends the query with its parameters and joins the plan lines', async () => {
	const statements: { text: string; params: readonly unknown[] }[] = [];

	const connection = {
		async unsafe<T>(text: string, params: readonly unknown[] = []): Promise<T[]> {
			statements.push({ text, params });

			return [{ 'QUERY PLAN': 'Seq Scan' }, { 'QUERY PLAN': '  Filter' }] as T[];
		},
	};

	await withTables(connection, [table] as const, async ([stock]) => {
		expect(await stock.clone().where({ owner: 'a' }).explain()).toBe('Seq Scan\n  Filter');
		expect(await stock.clone().where({ owner: 'a' }).explain({ analyze: true })).toBe(
			'Seq Scan\n  Filter',
		);
		await expect(stock.clone().lockForUpdate().explain({ analyze: true })).rejects.toThrow(
			'accepts only a plain read',
		);
	});

	expect(statements.map(({ text }) => text.slice(0, 24))).toEqual([
		'EXPLAIN SELECT "stock"."',
		'EXPLAIN (ANALYZE) SELECT',
	]);
	expect(statements[0]?.params).toEqual(['a']);
});

test('a class model reports the type and nullability of each field', () => {
	class Note extends defineModel({
		table: 'notes',
		fields: {
			id: field.number(),
			at: field.nullable(field.timestamp()),
			day: field.date(),
			on: field.boolean().nullable(),
			meta: field.json(),
			file: field.binary(),
		},
	}) {}

	expect(modelColumns(Note)).toEqual({
		id: { type: 'number', nullable: false },
		at: { type: 'timestamp', nullable: true },
		day: { type: 'date', nullable: false },
		on: { type: 'boolean', nullable: true },
		meta: { type: 'json', nullable: false },
		file: { type: 'binary', nullable: false },
	});
	expect(() => modelColumns(class {} as never)).toThrow();
});
