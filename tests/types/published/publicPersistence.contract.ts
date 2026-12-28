/** Checked against source and packed packages; never executed. */
import { type Database, defineTable } from '@getstrata/framework/database';
import { defineModel, field, type ModelAttributes } from '@getstrata/framework/model';

class Lead extends defineModel({
	table: 'leads',
	fields: { id: field.string(), email: field.string(), attempts: field.number() },
}) {}

class Stock extends defineModel({
	table: 'stock',
	primaryKey: 'sku',
	fields: { sku: field.string(), quantity: field.number() },
}) {}

type LeadRecord = ModelAttributes<Lead>;

const leads = defineTable<LeadRecord, 'id'>({
	name: 'leads',
	primaryKey: 'id',
	columns: ['id', 'email', 'attempts'],
});

const stock = defineTable<ModelAttributes<Stock>, 'sku'>({
	name: 'stock',
	primaryKey: 'sku',
	columns: ['sku', 'quantity'],
});

export async function persistenceRejections(database: Database): Promise<void> {
	const table = database.table(leads);

	const row = { id: 'id', email: 'fixture@example.test', attempts: 0 };

	const stored: LeadRecord | null = await table.upsert(row, ['email'], ['email']);

	void stored;
	// @ts-expect-error A conflict target is a column.
	table.upsert(row, ['missing'], ['email']);
	// @ts-expect-error An updated column is a column.
	table.upsert(row, ['email'], ['missing']);
	// @ts-expect-error A value has its column's type.
	table.upsert({ id: 'id', email: 1, attempts: 0 }, ['email'], ['email']);
	// @ts-expect-error A number column takes no string.
	table.upsert({ ...row, attempts: 'wrong' }, ['email'], ['email']);
	// @ts-expect-error The stored row has the declared columns.
	table.upsert(row, ['email'], ['email']).then((saved) => saved?.missing);
	// @ts-expect-error The primary key of the table is a string.
	table.findById(123);
	// @ts-expect-error A declared primary key other than "id" keeps its type.
	database.table(stock).findById(123);
	// @ts-expect-error The primary key names a column.
	database.table<LeadRecord, 'missing'>(leads);
	// @ts-expect-error The primary key of a model keeps its type.
	Stock.find(123);
	// @ts-expect-error A bound model keeps it too.
	database.model(Lead).find(123);
}
