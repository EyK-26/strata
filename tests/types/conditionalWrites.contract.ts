import type { DatabaseSession } from '@getstrata/core/database/session';
import { defineTable } from '@getstrata/core/database/table';

const tableDefinition = defineTable<{ id: number; stock: number; owner: string }, 'id'>({
	name: 'stock',
	primaryKey: 'id',
	columns: ['id', 'stock', 'owner'],
});

export async function writeContracts(database: DatabaseSession): Promise<void> {
	const tableQuery = database.table(tableDefinition);

	const count: number = await tableQuery
		.clone()
		.where({ id: 1, owner: 'expected' })
		.update({ stock: 1 });

	const rows: { stock: number }[] = await tableQuery
		.clone()
		.where({ id: 1 })
		.updateReturning({ stock: 1 }, 'stock');

	void count;
	void rows;
	// @ts-expect-error Primary keys cannot be updated through conditional writes.
	tableQuery.clone().where({ id: 1 }).update({ id: 2 });
	// @ts-expect-error Values keep their declared types.
	tableQuery.clone().where({ id: 1 }).update({ stock: 'bad' });
	// @ts-expect-error Projections must be declared columns.
	tableQuery.clone().where({ id: 1 }).updateReturning({ stock: 1 }, 'missing');
}
