import { describe, expect, test } from 'bun:test';

import {
	assertSafeProjectionExpression,
	buildProjectionQuery,
	qualifyColumn,
} from '@getstrata/core/database/query';
import { dialectFor, type SqlDriver } from '@getstrata/core/database/sqlDialects';
import { defineTable } from '@getstrata/core/database/table';

type Invoice = { id: number; amount: number };

const invoiceTable = defineTable<Invoice, 'id'>({
	name: 'invoices',
	primaryKey: 'id',
	columns: ['id', 'amount'],
});

const drivers: readonly SqlDriver[] = ['pgsql', 'mysql', 'sqlite'];

describe('projection expression safety', () => {
	for (const driver of drivers) {
		test(`${driver} accepts the aggregates the repository compiles for it`, () => {
			const dialect = dialectFor(driver);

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

		test(`${driver} rejects injected or foreign-quoted projections`, () => {
			const dialect = dialectFor(driver);

			const foreign = driver === 'mysql' ? '"invoices"."amount"' : '`invoices`.`amount`';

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
	}

	test('defaults to PostgreSQL quoting when no dialect is supplied', () => {
		expect(() => assertSafeProjectionExpression('SUM("invoices"."amount")')).not.toThrow();
		expect(() => assertSafeProjectionExpression('SUM(`invoices`.`amount`)')).toThrow(
			'Unsafe projection expression',
		);
	});
});
