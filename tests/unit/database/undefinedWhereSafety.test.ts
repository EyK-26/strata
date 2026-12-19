import { expect, test } from 'bun:test';

import { op } from '@getstrata/core/database/model';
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
	op({} as never),
	op({ isNull: null } as never),
	undefined,
	op({ in: [undefined] } as never),
	op({ in: [1, undefined] } as never),
	op({ in: new Array(1) }),
	op({ eq: undefined } as never),
	op({ ne: undefined } as never),
	op({ in: undefined } as never),
	op({ in: [undefined] } as never),
	op({ notIn: [1, undefined] } as never),
	op({ gt: undefined } as never),
	op({ gte: undefined } as never),
	op({ lt: undefined } as never),
	op({ lte: undefined } as never),
	op({ isNull: undefined } as never),
	op({ ilike: undefined } as never),
	op({ tsMatch: undefined } as never),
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

test('omission, null comparisons and explicit membership retain their meaning', () => {
	expect(buildWhereClause(dialect, table.name)).toEqual({ clause: '', params: [] });
	for (const value of [null, op({ eq: null }), op({ isNull: true })]) {
		expect(buildWhereClause(dialect, table.name, { name: value })).toEqual({
			clause: ' WHERE "where_safety_rows"."name" IS NULL',
			params: [],
		});
	}

	for (const value of [op({ ne: null }), op({ isNull: false })]) {
		expect(buildWhereClause(dialect, table.name, { name: value })).toEqual({
			clause: ' WHERE "where_safety_rows"."name" IS NOT NULL',
			params: [],
		});
	}

	expect(buildWhereClause(dialect, table.name, { id: op({ in: [0, 1] }) }).params).toEqual([0, 1]);
	expect(buildWhereClause(dialect, table.name, { id: op({ in: [] }) }).clause).toBe(' WHERE 1 = 0');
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
	expect(() => buildWhereClause(dialect, table.name, { id: op(operator) })).toThrow(TypeError);
});
