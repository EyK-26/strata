import { describe, expect, test } from 'bun:test';

import {
	enableTenantRlsSql,
	enableUserOwnedRlsSql,
	generatedRlsBootstrapSql,
	RLS_HELPER_SQL,
} from '@getstrata/core/tenant/enableTenantRls';

describe('enableTenantRls', () => {
	test('rejects unsafe table names', () => {
		expect(() => enableTenantRlsSql('notes; drop table users')).toThrow('Invalid SQL identifier');
		expect(() => enableTenantRlsSql('1notes')).toThrow('Invalid SQL identifier');
	});

	test('emits FORCE RLS and a tenant isolation policy', () => {
		const sql = enableTenantRlsSql('notes');

		expect(sql).toContain('ALTER TABLE notes ENABLE ROW LEVEL SECURITY');
		expect(sql).toContain('ALTER TABLE notes FORCE ROW LEVEL SECURITY');
		expect(sql).toContain('CREATE POLICY tenant_isolation ON notes');
		expect(sql).toContain('tenant_id = app_current_tenant_id()');
		expect(sql).not.toContain('app_bypass_rls');
		expect(sql).not.toContain('app.bypass_rls');
		expect(sql).not.toContain('app_bypass_identifier()');
	});

	test('bootstraps helper functions plus each table', () => {
		const sql = generatedRlsBootstrapSql(['notes', 'projects']);

		expect(sql).toContain(RLS_HELPER_SQL.trim().slice(0, 40));
		expect(sql).toContain('app_current_tenant_id');
		expect(sql).not.toContain('app_bypass_rls');
		expect(sql).not.toContain('app.bypass_rls');
		expect(sql).toContain('app.bypass_identifier');
		expect(sql).toContain('app_bypass_identifier()');
		expect(sql).toContain('ALTER TABLE notes ENABLE ROW LEVEL SECURITY');
		expect(sql).toContain('ALTER TABLE projects ENABLE ROW LEVEL SECURITY');
		expect(sql).toContain('ALTER TABLE notes FORCE ROW LEVEL SECURITY');
		expect(sql).toContain('ALTER TABLE projects FORCE ROW LEVEL SECURITY');
	});

	test('generated bootstrap FORCE RLS includes users when listed', () => {
		const sql = generatedRlsBootstrapSql(['notes', 'users']);

		expect(sql).toContain('ALTER TABLE users ENABLE ROW LEVEL SECURITY');
		expect(sql).toContain('ALTER TABLE users FORCE ROW LEVEL SECURITY');
		expect(sql).toContain('id::text = app_bypass_identifier()');
		expect(sql).toContain('email_lookup = app_bypass_identifier()');
		expect(sql).not.toContain(' email = app_bypass_identifier()');
	});

	test('emits FORCE RLS for user-owned tables without tenant_id', () => {
		const sql = enableUserOwnedRlsSql('sessions');

		expect(sql).toContain('ALTER TABLE sessions ENABLE ROW LEVEL SECURITY');
		expect(sql).toContain('ALTER TABLE sessions FORCE ROW LEVEL SECURITY');
		expect(sql).toContain('CREATE POLICY tenant_isolation ON sessions');
		expect(sql).toContain('u.id = sessions.user_id AND u.tenant_id = app_current_tenant_id()');
		expect(sql).toContain('EXISTS (');
		expect(sql).toContain('(SELECT app_bypass_identifier()) IS NOT NULL');
		expect(sql).toContain('sessions.id::text = app_bypass_identifier()');
		expect(sql).toContain('sessions.user_id::text = app_bypass_identifier()');
		expect(() => enableUserOwnedRlsSql('sessions; drop table users')).toThrow(
			'Invalid SQL identifier',
		);
		expect(() => enableUserOwnedRlsSql('sessions', 'user-id')).toThrow('Invalid SQL identifier');
		expect(enableUserOwnedRlsSql('U', 'owner_id')).toContain('owner_user.id = U.owner_id');
		const memberships = enableUserOwnedRlsSql('memberships');

		expect(memberships).toContain('memberships.user_id::text = app_bypass_identifier()');
	});

	test('generated bootstrap includes user-owned session and token tables', () => {
		const sql = generatedRlsBootstrapSql(
			['notes', 'users'],
			['sessions', 'api_tokens', 'auth_one_time_tokens'],
		);

		expect(sql).toContain('ALTER TABLE sessions FORCE ROW LEVEL SECURITY');
		expect(sql).toContain('ALTER TABLE api_tokens FORCE ROW LEVEL SECURITY');
		expect(sql).toContain('ALTER TABLE auth_one_time_tokens FORCE ROW LEVEL SECURITY');
		expect(sql).toContain('u.id = api_tokens.user_id AND u.tenant_id = app_current_tenant_id()');
		expect(sql).toContain(
			'u.id = auth_one_time_tokens.user_id AND u.tenant_id = app_current_tenant_id()',
		);
		expect(sql).toContain('api_tokens.token_hash = app_bypass_identifier()');
		expect(sql).toContain('auth_one_time_tokens.token_hash = app_bypass_identifier()');
		expect(sql).not.toMatch(
			/CREATE POLICY tenant_isolation ON notes[\s\S]*app_bypass_identifier\(\)[\s\S]*CREATE POLICY tenant_isolation ON users/,
		);
	});
});
