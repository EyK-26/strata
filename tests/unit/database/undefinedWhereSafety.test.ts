import { expect, test } from 'bun:test';

import {
	buildAdvancedWhereClause,
	buildSelectQuery,
	buildWhereClause,
} from '@getstrata/core/database/query';
import { postgresDialect } from '@getstrata/core/database/sqlDialects';
import { defineTable } from '@getstrata/core/database/table';
import { WhereBuilder } from '@getstrata/core/database/whereBuilder';

type Row = { id: number; name: string | null };

const table = defineTable<Row, 'id'>({
	name: 'where_safety_rows',
	primaryKey: 'id',
	columns: ['id', 'name'],
});

const dialect = postgresDialect;

for (const value of [
	{},
	{ isNull: null },
	undefined,
	[undefined],
	[1, undefined],
	new Array(1),
	{ eq: undefined },
	{ ne: undefined },
	{ in: undefined },
	{ in: [undefined] },
	{ notIn: [1, undefined] },
	{ gt: undefined },
	{ gte: undefined },
	{ lt: undefined },
	{ lte: undefined },
	{ isNull: undefined },
	{ ilike: undefined },
	{ tsMatch: undefined },
]) {
	test(`invalid predicate values are rejected: ${JSON.stringify(value)}`, () => {
		const where = { name: 'restricted', id: value as never };

		expect(() => buildWhereClause(dialect, table.name, where)).toThrow(TypeError);
		expect(() => buildSelectQuery(dialect, table, { where })).toThrow(TypeError);
		expect(() => new WhereBuilder<Row>().where(where)).toThrow(TypeError);
		expect(() => new WhereBuilder<Row>().orWhere(where)).toThrow(TypeError);
		expect(() =>
			buildAdvancedWhereClause(dialect, table.name, {}, [
				{ kind: 'and', group: [{ kind: 'or', where }] },
			]),
		).toThrow(TypeError);
	});
}

test('row comparisons reject undefined and sparse values', () => {
	for (const values of [[undefined], new Array(1)]) {
		expect(() =>
			buildAdvancedWhereClause(dialect, table.name, {}, [
				{ kind: 'and', compareRow: { columns: ['id'], operator: 'gt', values } },
			]),
		).toThrow(TypeError);
	}
});

test('omission, null comparisons and ordinary arrays keep their existing meanings', () => {
	expect(buildWhereClause(dialect, table.name)).toEqual({ clause: '', params: [] });
	for (const value of [null, { eq: null }, { isNull: true }]) {
		expect(buildWhereClause(dialect, table.name, { name: value })).toEqual({
			clause: ' WHERE "where_safety_rows"."name" IS NULL',
			params: [],
		});
	}

	for (const value of [{ ne: null }, { isNull: false }]) {
		expect(buildWhereClause(dialect, table.name, { name: value })).toEqual({
			clause: ' WHERE "where_safety_rows"."name" IS NOT NULL',
			params: [],
		});
	}

	expect(buildWhereClause(dialect, table.name, { id: [0, 1] }).params).toEqual([0, 1]);
	expect(buildWhereClause(dialect, table.name, { id: [] }).clause).toBe(' WHERE 1 = 0');
});

test('operators that lose their operand during compilation cannot silently disappear', () => {
	const operator = { eq: 1 };

	Object.defineProperty(operator, 'eq', {
		enumerable: true,
		get() {
			Reflect.deleteProperty(operator, 'eq');

			return 1;
		},
	});
	expect(() => buildWhereClause(dialect, table.name, { id: operator })).toThrow(TypeError);
});
