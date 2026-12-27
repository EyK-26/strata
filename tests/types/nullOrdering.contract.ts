import { defineModel, field } from '#core/database/modelAuthoring';
import type { DatabaseSession } from '#core/database/session';
import { defineTable } from '#core/database/table';

const table = defineTable<{ id: number; attempted: string | null }, 'id'>({
	name: 'receipts',
	primaryKey: 'id',
	columns: ['id', 'attempted'],
});

class Receipt extends defineModel({
	table: 'receipts',
	fields: { id: field.number(), attempted: field.nullable(field.string()) },
}) {}

const tableDefinition = table;

export function nullOrderingContracts(database: DatabaseSession) {
	const records = database.table(tableDefinition);

	const bound = database.model(Receipt);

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
