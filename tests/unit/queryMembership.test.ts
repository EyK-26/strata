import { describe, expect, test } from 'bun:test';

import { op } from '@getstrata/core/database/model';

import { buildInClause, IN_ARRAY_THRESHOLD } from '../../src/core/database/queryMembership';
import { buildCountQuery } from '../../src/core/database/querySelect';
import { pushParam } from '../../src/core/database/querySql';
import { buildWhereClause } from '../../src/core/database/queryWhere';
import {
	buildHasManyThroughQuery,
	buildPivotLookupQuery,
} from '../../src/core/database/relationQueries';
import { postgresDialect } from '../../src/core/database/sqlDialects';
import { defineTable } from '../../src/core/database/table';

const dialect = postgresDialect;

describe('PostgreSQL membership parameters', () => {
	test('retains small scalar lists, empty-list identities and parameter positions', () => {
		const params: unknown[] = ['scope'];

		expect(buildInClause(dialect, '"id"', [1, null, '2'], params)).toBe('"id" IN ($2, $3, $4)');
		expect(params).toEqual(['scope', 1, null, '2']);
		expect(buildInClause(dialect, '"id"', [], params)).toBe('1 = 0');
		expect(buildInClause(dialect, '"id"', [], params, true)).toBe('1 = 1');
		expect(buildInClause(dialect, '"id"', [3], params, true)).toBe('"id" NOT IN ($5)');
	});

	test('binds a large mixed list as escaped array text without dropping nulls or repeats', () => {
		const values = [
			null,
			'NULL',
			'quote"slash\\,{}',
			1.25,
			true,
			new Date('2026-01-02T03:04:05.000Z'),
			...Array(IN_ARRAY_THRESHOLD).fill('repeat'),
		];

		const params: unknown[] = ['scope'];

		expect(buildInClause(dialect, '"value"', values, params)).toBe('"value" = ANY($2)');
		expect(params).toHaveLength(2);
		expect(params[1]).toStartWith(
			'{NULL,"NULL","quote\\"slash\\\\,{}",1.25,true,"2026-01-02T03:04:05.000Z",',
		);
		expect(String(params[1]).match(/"repeat"/g)).toHaveLength(IN_ARRAY_THRESHOLD);
		const excluded: unknown[] = [];

		expect(buildInClause(dialect, '"value"', values, excluded, true)).toBe('"value" <> ALL($1)');
		expect(excluded).toEqual([params[1]]);
	});

	test('compacts when earlier predicates leave too few bind slots', () => {
		const params: unknown[] = Array(65534).fill(0);

		expect(buildInClause(dialect, '"id"', [1, 2], params)).toBe('"id" = ANY($65535)');
		expect(params).toHaveLength(65535);
		expect(() => pushParam(dialect, params, 'overflow')).toThrow('65535');
		expect(() => buildInClause(dialect, '"id"', [1], params)).toThrow('65535');
	});

	test.each(
		[undefined, {}, [], Number.NaN, Number.POSITIVE_INFINITY, new Date('invalid'), '\0'].map(
			(value) => ({ value }),
		),
	)('rejects unsupported large-list values explicitly: %j', ({ value }) => {
		const params: unknown[] = [];

		expect(() =>
			buildInClause(dialect, '"id"', [value, ...Array(IN_ARRAY_THRESHOLD).fill(1)], params),
		).toThrow();
		expect(params).toEqual([]);
	});

	test('compacts multiple large lists and preserves later scalar numbering', () => {
		const ids = Array.from({ length: 65536 }, (_, index) => index + 1);

		const { clause, params } = buildWhereClause(dialect, 'items', {
			id: op({ in: ids, notIn: ids, gt: 0 }),
		});

		expect(clause).toBe(
			' WHERE "items"."id" = ANY($1) AND "items"."id" <> ALL($2) AND "items"."id" > $3',
		);
		expect(params).toHaveLength(3);
		expect(params[2]).toBe(0);
	});

	test('pivot and both through-query shapes use the shared bounded membership compiler', () => {
		const ids = Array.from({ length: 65536 }, (_, index) => index + 1);

		const table = defineTable<{ id: number; bridge_id: number; position: number }, 'id'>({
			name: 'items',
			primaryKey: 'id',
			columns: ['id', 'bridge_id', 'position'],
		});

		expect(buildCountQuery(dialect, table)).toEqual({
			text: 'SELECT COUNT(*) AS count FROM "items"',
			params: [],
		});

		const relation = {
			throughTable: 'bridges',
			firstKey: 'parent_id',
			secondLocalKey: 'id',
			secondKey: 'bridge_id',
		};

		const pivot = buildPivotLookupQuery(
			dialect,
			{ pivotTable: 'bridges', foreignPivotKey: 'parent_id' },
			ids,
		);

		expect(pivot.text).toContain('= ANY($1)');
		expect(pivot.params).toHaveLength(1);
		for (const bounded of [false, true]) {
			const query = buildHasManyThroughQuery(dialect, table, relation, ids, {
				where: { position: op({ gt: 0 }) },
				orderBy: { position: 'desc' },
				...(bounded ? { limit: 1, offset: 1 } : {}),
			});

			expect(query.text).toContain('"bridges"."parent_id" = ANY($1)');
			expect(query.text).toContain('"items"."position" > $2');
			expect(query.params.length).toBeLessThan(10);
			expect(query.params[1]).toBe(0);
		}
	});
});
