import { expect, test } from 'bun:test';

import { buildSelectQuery } from '#core/database/querySelect';
import { buildWhereClause } from '#core/database/queryWhere';
import { defineTable } from '#core/database/table';

type Invoice = { id: number; status: string; total: number };

const invoices = defineTable<Invoice, 'id'>({
	name: 'invoices',
	primaryKey: 'id',
	columns: ['id', 'status', 'total'],
});

test('undefined where filters are rejected instead of broadening the query', () => {
	expect(() => buildWhereClause<Invoice>('invoices', { status: undefined, total: 5 })).toThrow(
		TypeError,
	);
	expect(() => buildWhereClause<Invoice>('invoices', { status: undefined })).toThrow(TypeError);
});

test('PostgreSQL text column selections cast to text', () => {
	const query = buildSelectQuery(invoices, {
		select: [
			{ kind: 'column', table: 'invoices', column: 'id' },
			{ kind: 'textColumn', table: 'invoices', column: 'total', as: 'total_text' },
		],
	});

	expect(query.text).toBe(
		'SELECT "invoices"."id", "invoices"."total"::text AS "total_text" FROM "invoices"',
	);
	expect(query.params).toEqual([]);
});
