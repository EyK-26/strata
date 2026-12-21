import { defineModel, Model } from '@getstrata/core/database/model';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { defineTable } from '@getstrata/core/database/table';

const table = defineTable<{ id: number; attempted: string | null }, 'id'>({
	name: 'receipts',
	primaryKey: 'id',
	columns: ['id', 'attempted'],
});

class Receipt extends Model<{ id: number; attempted: string | null }, 'id'> {}

const tableDefinition = table;

const modelDefinition = defineModel({
	name: 'Receipt',
	table: tableDefinition,
	dependencies: [] as const,
	attributes: {},
	construct: (state, binding) => new Receipt(state, binding),
});

export function nullOrderingContracts(database: DatabaseSession) {
	const records = database.table(tableDefinition);

	const bound = database.model(modelDefinition);

	records
		.clone()
		.orderBy([{ column: 'attempted', nulls: 'first' }, { column: 'id' }])
		.project(['id']);
	bound.query().orderBy({ column: 'attempted', direction: 'desc', nulls: 'last' }).select('id');
	// @ts-expect-error Null placement is an enum, not arbitrary SQL.
	bound.query().orderBy({ column: 'attempted', nulls: 'FIRST; DROP TABLE receipts' });
	// @ts-expect-error Ordering remains restricted to declared columns.
	records.clone().orderBy({ column: 'missing', nulls: 'first' });
}
