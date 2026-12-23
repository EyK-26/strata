import { describe, expect, test } from 'bun:test';

import {
	assertSafeProjectionExpression,
	buildProjectionQuery,
	qualifyColumn,
} from '@getstrata/core/database/query';
import { postgresDialect } from '@getstrata/core/database/sqlDialects';
import { defineTable } from '@getstrata/core/database/table';

type Invoice = { id: number; amount: number };

const invoiceTable = defineTable<Invoice, 'id'>({
	name: 'invoices',
	primaryKey: 'id',
	columns: ['id', 'amount'],
});

describe('projection expression safety', () => {
	test('PostgreSQL accepts the aggregates compiled by the query builder', () => {
		const dialect = postgresDialect;

		const column = qualifyColumn(dialect, invoiceTable.name, 'amount');

		for (const fn of ['SUM', 'AVG', 'MIN', 'MAX'] as const) {
			const { text } = buildProjectionQuery(dialect, invoiceTable, `${fn}(${column})`, 'value');

			expect(text).toContain(`${fn}(${column})`);
		}

		expect(() => assertSafeProjectionExpression('COUNT(*)', dialect)).not.toThrow();
		expect(() =>
			assertSafeProjectionExpression(dialect.quoteIdentifier('amount'), dialect),
		).not.toThrow();
	});

	test('PostgreSQL rejects injected or foreign-quoted projections', () => {
		const dialect = postgresDialect;

		const foreign = '`invoices`.`amount`';

		for (const expression of [
			'AVG(amount); DROP TABLE invoices;',
			`SUM(${foreign})`,
			'SUM(1)',
			`${dialect.quoteIdentifier('amount')} OR 1=1`,
		]) {
			expect(() => buildProjectionQuery(dialect, invoiceTable, expression, 'value')).toThrow(
				'Unsafe projection expression',
			);
		}
	});

	test('direct validation follows the supplied identifier quoting', () => {
		expect(() =>
			assertSafeProjectionExpression('SUM("invoices"."amount")', postgresDialect),
		).not.toThrow();
		expect(() =>
			assertSafeProjectionExpression('SUM(`invoices`.`amount`)', postgresDialect),
		).toThrow('Unsafe projection expression');
	});
});
