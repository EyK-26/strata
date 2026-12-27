import { expect, test } from 'bun:test';

import { defineTable } from '#core/database/table';

import { withTables } from '../../helpers/boundTableHarness';

type Invoice = { id: number; amount: number };

const invoiceTable = defineTable<Invoice, 'id'>({
	name: 'invoices',
	primaryKey: 'id',
	columns: ['id', 'amount'],
});

test('a column name with a quote or a semicolon is refused before SQL', async () => {
	const statements: string[] = [];

	await withTables(
		{
			async unsafe<T>(text: string) {
				statements.push(text);

				return [] as T[];
			},
		},
		[invoiceTable] as const,
		async ([invoices]) => {
			for (const name of ['amount"', 'amount;', 'amount"; DROP TABLE invoices; --']) {
				const column = name as 'amount';

				const reads = {
					where: () => invoices.clone().where({ [column]: 1 }),
					orderBy: () => invoices.clone().orderBy({ [column]: 'asc' }),
					select: () => invoices.clone().select(['id', column]),
					groupBy: () => invoices.clone().groupBy(column),
					join: () => invoices.clone().join(`invoices.${name}`, 'lines.invoice_id'),
				};

				const calls: Record<string, () => Promise<unknown>> = {
					...Object.fromEntries(
						Object.entries(reads).map(([clause, build]) => [clause, async () => build().get()]),
					),
					create: async () => invoices.create({ id: 1, amount: 1, ...{ [name]: 1 } }),
					upsertValues: async () => invoices.upsert({ id: 1, [column]: 1 }, ['id']),
					upsertConflict: async () => invoices.upsert({ id: 1, amount: 1 }, [column]),
					upsertUpdate: async () => invoices.upsert({ id: 1, amount: 1 }, ['id'], [column]),
				};

				for (const [clause, call] of Object.entries(calls)) {
					const outcome = await call().then(
						() => 'resolved',
						(error: unknown) => String(error),
					);

					expect({ clause, name, outcome }).toEqual({
						clause,
						name,
						outcome: expect.stringMatching(
							/Invalid SQL identifier|Invalid qualified column|undeclared column|Unknown (projection )?column/,
						),
					});
				}
			}

			expect(statements).toEqual([]);
		},
	);
});
