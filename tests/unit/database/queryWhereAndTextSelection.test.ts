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

test('undefined where filters are omitted rather than bound', () => {
	const dialect = dialectFor('pgsql');

	expect(buildWhereClause<Invoice>(dialect, 'invoices', { status: undefined, total: 5 })).toEqual({
		clause: ' WHERE "invoices"."total" = $1',
		params: [5],
	});
	expect(buildWhereClause<Invoice>(dialect, 'invoices', { status: undefined })).toEqual({
		clause: '',
		params: [],
	});
});

test('PostgreSQL text column selections use the dialect cast without the SQLite REAL guard', () => {
	const query = buildSelectQuery(dialectFor('pgsql'), invoices, {
		select: [
			{ kind: 'column', table: 'invoices', column: 'id' },
			{ kind: 'textColumn', table: 'invoices', column: 'total', as: 'total_text' },
		],
		where: { status: undefined },
	});

	expect(query.text).toBe(
		'SELECT "invoices"."id", "invoices"."total"::text AS "total_text" FROM "invoices"',
	);
	expect(query.params).toEqual([]);
});
