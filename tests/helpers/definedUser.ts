import { defineModel, field } from '#core/database/modelAuthoring';

/** A users model for applications whose boot is inspected without a database. */
export class User extends defineModel({
	table: 'users',
	fields: {
		id: field.number(),
		email: field.string(),
		name: field.string(),
		tenant_id: field.number(),
	},
	defaultOrderBy: { column: 'id', direction: 'ASC' },
}) {}
