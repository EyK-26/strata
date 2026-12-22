import { defineModel, Model } from '@getstrata/core/database/model';
import type { DatabaseSession, TransactionSession } from '@getstrata/core/database/session';
import { defineTable } from '@getstrata/core/database/table';

const table = defineTable<{ id: number; stock: number }, 'id'>({
	name: 'stock',
	primaryKey: 'id',
	columns: ['id', 'stock'],
});

class Stock extends Model<{ id: number; stock: number }, 'id'> {}

const tableDefinition = table;

const modelDefinition = defineModel({
	name: 'Stock',
	table: tableDefinition,
	dependencies: [] as const,
	attributes: {},
	construct: (state, binding) => new Stock(state, binding),
});

export async function lockContracts(database: DatabaseSession): Promise<void> {
	const bound = database.model(modelDefinition);

	const row: Stock | null = await bound.query().where({ id: 1 }).lockForUpdate().first();

	const projection: { stock: number } | null = await bound
		.query()
		.sharedLock({ wait: 'nowait' })
		.select('stock')
		.first();

	void row;
	void projection;
	// @ts-expect-error Invalid wait mode cannot be admitted by typed consumers.
	bound.query().lockForUpdate({ wait: 'forever' });
}

/** A domain function selects its query on the explicitly supplied session. */
export function stockQueryContract(database: DatabaseSession, child: TransactionSession) {
	const stock = (session: DatabaseSession | TransactionSession) =>
		session.table(table).where({ stock: 1 });

	const selected: ReturnType<typeof stock> = stock(child);

	const original = stock(database);

	// @ts-expect-error Session ownership cannot be replaced structurally.
	original.cloneWithConnection(child);

	return selected;
}
