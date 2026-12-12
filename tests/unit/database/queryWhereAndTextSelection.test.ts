import { expect, test } from 'bun:test';

import { buildSelectQuery, buildWhereClause } from '@getstrata/core/database/query';
import { dialectFor } from '@getstrata/core/database/sqlDialects';
import { defineTable } from '@getstrata/core/database/table';

type Invoice = { id: number; status: string; total: number };

const invoices = defineTable<Invoice, 'id'>({
	name: 'invoices',
	primaryKey: 'id',
	columns: ['id', 'status', 'total'],
});

test('undefined where filters are rejected instead of broadening the query', () => {
	const dialect = dialectFor('pgsql');

	expect(() =>
		buildWhereClause<Invoice>(dialect, 'invoices', { status: undefined, total: 5 }),
	).toThrow(TypeError);
	expect(() => buildWhereClause<Invoice>(dialect, 'invoices', { status: undefined })).toThrow(
		TypeError,
	);
});

test('PostgreSQL text column selections use the dialect text cast', () => {
	const query = buildSelectQuery(dialectFor('pgsql'), invoices, {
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
