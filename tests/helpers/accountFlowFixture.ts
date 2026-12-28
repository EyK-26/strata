import type { SQL } from 'bun';

import { defineModel, field } from '#core/database/modelAuthoring';

import { decide } from '../../packages/create-strata/src/decisions.ts';
import { parseFlags } from '../../packages/create-strata/src/flags.ts';
import { createAccountSchemaMigration } from '../../src/bootstrap/auth/accountSchema';

const userFields = {
	id: field.number(),
	name: field.string(),
	email: field.string(),
	email_lookup: field.string(),
	password: field.string(),
	is_admin: field.boolean(),
	is_active: field.boolean(),
	auth_version: field.number(),
	tenant_id: field.number(),
	mfa_secret: field.nullable(field.string()),
	mfa_enabled: field.boolean(),
	mfa_recovery_codes: field.nullable(field.string()),
	mfa_last_totp_step: field.nullable(field.string()),
	session_valid_after: field.nullable(field.timestamp()),
	email_verified_at: field.nullable(field.timestamp()),
};

class User extends defineModel({
	table: 'users',
	fields: userFields,
}) {
	static $fillable = [
		'name',
		'email',
		'email_lookup',
		'password',
		'is_admin',
		'is_active',
		'tenant_id',
		'mfa_secret',
		'mfa_enabled',
		'mfa_recovery_codes',
		'session_valid_after',
		'email_verified_at',
	] as const;
	static $timestamps = false;
}

async function createAccountFlowSchema(admin: SQL) {
	const plan = decide(
		parseFlags(['--frontend=react', '--api-tokens', '--passkeys', '--oidc', '--tenancy=rls']),
	);

	await createAccountSchemaMigration('0001_account_schema', { rls: plan.rls }).up({
		async unsafe<T>(statement: string, params: readonly unknown[] = []) {
			return admin.unsafe<T[]>(statement, [...params]);
		},
	});

	await admin.unsafe("INSERT INTO tenant (id, slug) VALUES (1, 'one'), (2, 'two')");
}

export { createAccountFlowSchema, User, userFields };
