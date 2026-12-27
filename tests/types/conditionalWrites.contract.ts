import type { DatabaseSession } from '#core/database/session';
import { defineTable } from '#core/database/table';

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

	void count;
	// @ts-expect-error Primary keys cannot be updated through conditional writes.
	tableQuery.clone().where({ id: 1 }).update({ id: 2 });
	// @ts-expect-error Values keep their declared types.
	tableQuery.clone().where({ id: 1 }).update({ stock: 'bad' });
}
