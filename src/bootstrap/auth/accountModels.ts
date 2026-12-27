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
		consumed_at: field.nullable(field.timestamp()),
		email: field.nullable(field.string()),
	},
	defaultOrderBy: { column: 'id', direction: 'ASC' },
}) {
	static $fillable = [
		'purpose',
		'user_id',
		'token_hash',
		'expires_at',
		'consumed_at',
		'email',
	] as const;

	// Row-level security applications: a trigger sets it and the table's policy reads it.
	static $databaseColumns = ['owner_tenant_id'] as const;

	static $timestamps = false;
}

const apiTokenColumns = {
	id: field.number(),
	user_id: field.number(),
	name: field.string(),
	token_hash: field.string(),
	abilities: field.string(),
	expires_at: field.nullable(field.timestamp()),
	last_used_at: field.nullable(field.timestamp()),
	created_at: field.timestamp(),
};

const API_TOKEN_FILLABLE = [
	'user_id',
	'name',
	'token_hash',
	'abilities',
	'expires_at',
	'last_used_at',
] as const;

export class ApiToken extends defineModel({
	table: 'api_tokens',
	fields: apiTokenColumns,
	defaultOrderBy: { column: 'id', direction: 'ASC' },
}) {
	static $fillable = API_TOKEN_FILLABLE;

	static $timestamps = false;
}

/** The token model under RLS, where a token may name the workspace it acts in. */
export class WorkspaceApiToken extends defineModel({
	table: 'api_tokens',
	fields: { ...apiTokenColumns, tenant_id: field.nullable(field.number()) },
	defaultOrderBy: { column: 'id', direction: 'ASC' },
}) {
	static $fillable = [...API_TOKEN_FILLABLE, 'tenant_id'] as const;

	static $timestamps = false;
}
