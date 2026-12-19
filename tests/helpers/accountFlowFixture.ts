import { createAccountStateMigration } from '@getstrata/core/auth/accountStateMigration';
import { defineModel, field } from '@getstrata/core/database/model';
import type { SQL } from 'bun';

import { compileStarterFeatures } from '../../packages/strata-starter/src/featurePlan';
import { renderStarterSchemaMigration } from '../../packages/strata-starter/src/renderMigrations';

import { fixtureLayers, parseFixtureArgs } from './starterFixture';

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

class ApiToken extends defineModel({
	table: 'api_tokens',
	fields: {
		id: field.number(),
		user_id: field.number(),
		tenant_id: field.nullable(field.number()),
		name: field.string(),
		token_hash: field.string(),
		abilities: field.string(),
		expires_at: field.nullable(field.timestamp()),
		last_used_at: field.nullable(field.timestamp()),
	},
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

class AuthOneTimeToken extends defineModel({
	table: 'auth_one_time_tokens',
	fields: {
		id: field.number(),
		purpose: field.string(),
		user_id: field.number(),
		token_hash: field.string(),
		expires_at: field.timestamp(),
		consumed_at: field.nullable(field.timestamp()),
	},
}) {
	static $fillable = ['purpose', 'user_id', 'token_hash', 'expires_at', 'consumed_at'] as const;
	static $timestamps = false;
}

async function createAccountFlowSchema(admin: SQL) {
	const plan = compileStarterFeatures(
		fixtureLayers(
			parseFixtureArgs([
				'--frontend=react',
				'--auth=cookie-token',
				'--passkeys',
				'--oidc',
				'--tenancy=rls',
				'--mfa',
				'--email-verification',
			]),
		),
	);

	const [up = ''] = renderStarterSchemaMigration(plan).split('async down(db)');

	for (const match of up.matchAll(/await db\.unsafe\(("(?:\\.|[^"\\])*")\);/g)) {
		await admin.unsafe(JSON.parse(match[1] ?? '""'));
	}

	await createAccountStateMigration('0006_account_state', { sessions: true }).up({
		async unsafe<T>(statement: string, params: readonly unknown[] = []) {
			return admin.unsafe<T[]>(statement, [...params]);
		},
	});
	await admin.unsafe("INSERT INTO tenant (id, slug) VALUES (1, 'one'), (2, 'two')");
}

export { ApiToken, AuthOneTimeToken, createAccountFlowSchema, User, userFields };
