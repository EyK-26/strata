/** Compiled against source and packed declarations; not executed. */
import { type Database, defineTable, type TransactionSession } from '@getstrata/framework/database';
import { defineModel, field } from '@getstrata/framework/model';

const table = defineTable<{ id: number; stock: number }, 'id'>({
	name: 'stock',
	primaryKey: 'id',
	columns: ['id', 'stock'],
});

class Stock extends defineModel({
	table: 'stock',
	fields: { id: field.number(), stock: field.number() },
}) {}

export async function lockContracts(database: Database): Promise<void> {
	const bound = database.model(Stock);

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
export function stockQueryContract(database: Database, child: TransactionSession) {
	const stock = (session: Database | TransactionSession) =>
		session.table(table).where({ stock: 1 });

	const selected: ReturnType<typeof stock> = stock(child);

	void stock(database);

	return selected;
}
