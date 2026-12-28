/** The framework's own models of the account tables. The users model is the application's. */
import { defineModel, field } from '#core/database/modelAuthoring';

// Timestamp columns use database defaults; no client timestamp is sent.
export class AuthOneTimeToken extends defineModel({
	table: 'auth_one_time_tokens',
	fields: {
		id: field.number(),
		purpose: field.string(),
		user_id: field.number(),
		token_hash: field.string(),
		expires_at: field.timestamp(),
		email: field.nullable(field.string()),
	},
	defaultOrderBy: { column: 'id', direction: 'ASC' },
}) {
	static $fillable = ['purpose', 'user_id', 'token_hash', 'expires_at', 'email'] as const;

	// Row-level security applications: a trigger sets it and the table's policy reads it.
	static $databaseColumns = ['owner_tenant_id'] as const;

	static $timestamps = false;
}

export class ApiToken extends defineModel({
	table: 'api_tokens',
	fields: {
		id: field.number(),
		user_id: field.number(),
		// The workspace a token acts in; null for a token of the account itself.
		tenant_id: field.nullable(field.number()),
		name: field.string(),
		token_hash: field.string(),
		abilities: field.string(),
		expires_at: field.nullable(field.timestamp()),
		last_used_at: field.nullable(field.timestamp()),
		created_at: field.timestamp(),
	},
	defaultOrderBy: { column: 'id', direction: 'ASC' },
}) {
	static $fillable = [
		'user_id',
		'tenant_id',
		'name',
		'token_hash',
		'abilities',
		'expires_at',
		'last_used_at',
	] as const;

	static $timestamps = false;
}
