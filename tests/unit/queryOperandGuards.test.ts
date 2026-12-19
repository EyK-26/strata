import { describe, expect, test } from 'bun:test';

import { QueryInputError } from '@getstrata/core/database/errors';
import { escapeLike, op } from '@getstrata/core/database/model';

import { keysetBoundary } from '../../src/core/database/keyset';
import { buildOrderByClause } from '../../src/core/database/queryClauses';
import { membership } from '../../src/core/database/queryExpression';
import { pushParam } from '../../src/core/database/querySql';
import {
	buildAdvancedWhereClause,
	buildWhereClause,
	remapExistsSql,
} from '../../src/core/database/queryWhere';
import { postgresDialect } from '../../src/core/database/sqlDialects';

const dialect = postgresDialect;

describe('ordering directions', () => {
	test.each(['asc', 'ASC', 'Asc', 'desc', 'DESC', 'dEsC'])('accepts %p', (direction) => {
		expect(buildOrderByClause(dialect, 'task', [{ column: 'id', direction } as never])).toBe(
			` ORDER BY "task"."id" ${direction.toUpperCase()}`,
		);
	});

	test.each(['descending', 'DESC ', ' asc', 'desc; drop table tasks', '', 'up', 1, null])(
		'refuses %p instead of ordering ascending',
		(direction) => {
			expect(() =>
				buildOrderByClause(dialect, 'task', [{ column: 'id', direction } as never]),
			).toThrow(new TypeError('Invalid ordering direction: expected asc or desc.'));
			expect(() => buildOrderByClause(dialect, 'task', { id: direction } as never)).toThrow(
				TypeError,
			);
		},
	);

	test('an omitted direction still orders ascending', () => {
		expect(buildOrderByClause(dialect, 'task', [{ column: 'id' } as never])).toBe(
			' ORDER BY "task"."id" ASC',
		);
	});
});

describe('null membership follows the scalar null rule', () => {
	test.each([
		[op({ in: [1, null] }), '("t"."c" IN ($1) OR "t"."c" IS NULL)', [1]],
		[op({ in: [null] }), '"t"."c" IS NULL', []],
		[op({ notIn: [1, null] }), '("t"."c" NOT IN ($1) AND "t"."c" IS NOT NULL)', [1]],
		[op({ notIn: [null, null] }), '"t"."c" IS NOT NULL', []],
		[op({ in: [2, null] }), '("t"."c" IN ($1) OR "t"."c" IS NULL)', [2]],
		[op({ in: [1, 2] }), '"t"."c" IN ($1, $2)', [1, 2]],
		[op({ notIn: [1] }), '"t"."c" NOT IN ($1)', [1]],
	])('%j', (filter, sql, params) => {
		expect(buildWhereClause(dialect, 't', { c: filter } as never)).toEqual({
			clause: ` WHERE ${sql}`,
			params,
		});
	});

	test('a large list strips null members from the bound array', () => {
		const values = [null, ...Array.from({ length: 1000 }, (_, index) => index)];

		const { clause, params } = buildWhereClause(dialect, 't', {
			c: op({ notIn: values }),
		} as never);

		expect(clause).toBe(' WHERE ("t"."c" <> ALL($1) AND "t"."c" IS NOT NULL)');
		expect(String(params[0])).not.toContain('NULL');
	});
});

describe('exact operands', () => {
	test.each([2 ** 53, -(2 ** 53), 2 ** 60, 1e300, Number.NaN, Number.NEGATIVE_INFINITY])(
		'refuses %p as a filter, a raw subquery parameter and a bound value',
		(value) => {
			expect(() => buildWhereClause(dialect, 't', { big: value } as never)).toThrow(
				`WHERE value for big is not an exact number (${String(value)})`,
			);
			expect(() => buildWhereClause(dialect, 't', { big: op({ gte: value }) } as never)).toThrow(
				'WHERE gte operand for big is not an exact number',
			);
			expect(() =>
				buildWhereClause(dialect, 't', { big: op({ notIn: [value] }) } as never),
			).toThrow('WHERE notIn values for big is not an exact number');
			expect(() =>
				buildAdvancedWhereClause(dialect, 't', {}, [
					{ kind: 'and', compareRow: { columns: ['big'], operator: 'gt', values: [value] } },
				]),
			).toThrow('Query parameter is not an exact number');
			expect(() => remapExistsSql('SELECT $1', [value], [])).toThrow(
				'Raw subquery parameter is not an exact number',
			);
			expect(() => pushParam(dialect, [], value)).toThrow('Pass a bigint or a string instead.');
		},
	);

	test.each([
		Number.MAX_SAFE_INTEGER,
		Number.MIN_SAFE_INTEGER,
		0,
		-0,
		1.5,
		0.1 + 0.2,
		1e-300,
		2n ** 60n,
		'9007199254740993',
	])('accepts %p', (value) => {
		const params: unknown[] = [];

		expect(pushParam(dialect, params, value)).toBe('$1');
		expect(params).toEqual([value]);
		expect(buildWhereClause(dialect, 't', { big: value } as never).params).toEqual([value]);
	});

	test('refuses a NUL character in any bound string', () => {
		expect(() => buildWhereClause(dialect, 't', { title: op({ eq: 'a\0' }) } as never)).toThrow(
			new TypeError('WHERE eq operand for title cannot contain a NUL character (U+0000).'),
		);
		expect(() => pushParam(dialect, [], '\0')).toThrow(
			new TypeError('Query parameter cannot contain a NUL character (U+0000).'),
		);
	});
});

describe('raw subquery placeholders', () => {
	function remap(sql: string, own: readonly unknown[], prior = 2): [string, unknown[]] {
		const params: unknown[] = Array(prior).fill('prior');

		return [remapExistsSql(sql, own, params), params.slice(prior)];
	}

	test('renumbers placeholders after the parameters bound before the fragment', () => {
		expect(remap('SELECT 1 FROM c WHERE c.a = $1 AND c.b = $2', ['x', 'y'])).toEqual([
			'SELECT 1 FROM c WHERE c.a = $3 AND c.b = $4',
			['x', 'y'],
		]);
		expect(remap('SELECT $1::int+$1', [1], 0)).toEqual(['SELECT $1::int+$1', [1]]);
	});

	test('copies quoted text, quoted identifiers, dollar quotes and comments unchanged', () => {
		const text = [
			"SELECT 1 WHERE c.body = '$1' AND c.note = 'it''s $1'",
			`AND "col$1" = $1 AND "a""$1" = E'\\'$1' AND e = e'\\\\' || $1`,
			'AND x = $$ $1 $$ AND y = $tag$ $1 $$ $1 $tag$ AND z = $_t1$ $1 $_t1$',
			'AND w$1 = 1 -- $1 in a comment',
			'AND v = /* $1 /* nested $1 */ $1 */ $1',
		].join('\n');

		const expected = [
			"SELECT 1 WHERE c.body = '$1' AND c.note = 'it''s $1'",
			`AND "col$1" = $3 AND "a""$1" = E'\\'$1' AND e = e'\\\\' || $3`,
			'AND x = $$ $1 $$ AND y = $tag$ $1 $$ $1 $tag$ AND z = $_t1$ $1 $_t1$',
			'AND w$1 = 1 -- $1 in a comment',
			'AND v = /* $1 /* nested $1 */ $1 */ $3',
		].join('\n');

		expect(remap(text, ['body'])).toEqual([expected, ['body']]);
	});

	test.each(['SELECT $2', 'SELECT $0', 'SELECT $1 + $99999999999999999999'])(
		'refuses %p, a placeholder outside the fragment parameters, without binding anything',
		(sql) => {
			const params: unknown[] = ['prior'];

			expect(() => remapExistsSql(sql, [1], params)).toThrow(RangeError);
			expect(params).toEqual(['prior']);
		},
	);

	test.each(["SELECT '$1", 'SELECT "x', 'SELECT $$ x', 'SELECT /* x', "SELECT E'\\'"])(
		'refuses unterminated text %p',
		(sql) => {
			expect(() => remapExistsSql(sql, [], [])).toThrow(
				'Raw subquery SQL has an unterminated quoted string',
			);
		},
	);

	test('refuses a fragment that is not an SQL string with a parameter array', () => {
		expect(() => remapExistsSql(1 as never, [], [])).toThrow(TypeError);
		expect(() => remapExistsSql('SELECT 1', 'x' as never, [])).toThrow(TypeError);
	});
});

describe('explicit query expressions', () => {
	test('binds literal scalar input and requires an explicit expression for structured values', () => {
		expect(buildWhereClause(dialect, 'rows', { label: 'a%_b' })).toEqual({
			clause: ' WHERE "rows"."label" = $1',
			params: ['a%_b'],
		});
		for (const value of [
			Object.freeze({ label: 'draft' }),
			['draft'],
			{ ...op({ eq: 'draft' }) },
		]) {
			expect(() => buildWhereClause(dialect, 'rows', { label: value as never })).toThrow(
				QueryInputError,
			);
		}
	});

	test('binds JSONB values and array contents using their respective equality semantics', () => {
		const members = ['first', 'two, parts', null];

		const value = { stage: { names: ['posted'] }, count: 2 };

		const json = op({ json: value });

		const array = op({ array: members });

		members[0] = 'later';
		value.stage.names.push('later');
		expect(buildWhereClause(dialect, 'rows', { settings: json, labels: array })).toEqual({
			clause: ' WHERE "rows"."settings" = $1::text::jsonb AND "rows"."labels" = $2',
			params: ['{"stage":{"names":["posted"]},"count":2}', '{"first","two, parts",NULL}'],
		});
		for (const operand of [
			op({ json: ['\0'] }),
			op({ json: { '\ud800': 'invalid key' } }),
			op({ array: ['\ud800'] }),
		]) {
			expect(() => buildWhereClause(dialect, 'rows', { settings: operand })).toThrow(
				QueryInputError,
			);
		}
	});

	test('escapes PostgreSQL pattern metacharacters for literal searches', () => {
		const needle = escapeLike('price%_\\');

		expect(
			buildWhereClause(dialect, 'rows', { label: op({ ilike: `%${needle}%` }) }).params,
		).toEqual(['%price\\%\\_\\\\%']);
	});
});

test('malformed operator, filter and cursor containers cannot become unrestricted queries', () => {
	for (const value of [null, [], 7, new Date()]) {
		expect(() => op(value as never)).toThrow(QueryInputError);
		expect(() => buildWhereClause(dialect, 'orders', value as never)).toThrow(QueryInputError);
	}

	expect(() => membership({} as never)).toThrow('require an array');
	expect(() => membership([1, {}])).toThrow('require scalar values');
	expect(() => buildWhereClause(dialect, 'orders', { created_at: new Date(NaN) })).toThrow(
		'valid Date',
	);
	const order = [{ column: 'id', direction: 'asc' as const }];

	expect(() => keysetBoundary(order, { version: 1, order, values: [] })).toThrow(
		'missing a boundary value',
	);
});

test('explicit JSON equality preserves nulls and booleans but rejects cycles or non-data objects', () => {
	const json = (value: unknown) =>
		buildWhereClause(dialect, 'items', { metadata: op({ json: value as never }) });

	const nested = Object.assign(Object.create(null), { enabled: true, children: [null, false] });

	expect(json(nested)).toEqual({
		clause: ' WHERE "items"."metadata" = $1::text::jsonb',
		params: [JSON.stringify(nested)],
	});
	const cyclic: unknown[] = [];

	cyclic.push(cyclic);
	for (const invalid of [cyclic, new Date(), new Map(), { nested: undefined }, [() => 1]]) {
		expect(() => json(invalid)).toThrow('finite, acyclic JSON data');
	}
});
