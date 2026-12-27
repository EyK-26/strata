import { describe, expect, test } from 'bun:test';

import { SQL } from 'bun';

import { createFrameworkSchemaMigration } from '#core/database/migrations/runner';
import { createJobFlowMigration } from '#core/queue/jobFlows';
import { enableTenantRlsSql, generatedRlsBootstrapSql } from '#core/tenant/enableTenantRls';

import { createAccountSchemaMigration } from '../../src/bootstrap/auth/accountSchema';
import {
	createBillingSchemaMigration,
	createWebhooksSchemaMigration,
} from '../../src/bootstrap/integrations/schema';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

/**
 * Tables of a tenant application that row-level security leaves open: none has a workspace
 * column. Sign-in replay records and provisioning claims are read before a workspace is known,
 * and only the operations role is granted the failed jobs.
 */
const SHARED_TABLES = [
	'auth_saml_assertions',
	'auth_saml_requests',
	'failed_job',
	'initial_admin_provisioning',
	'tenant',
];

describe('tenant RLS inventory', () => {
	test('isolates every table of a generated tenant schema that is not shared', () =>
		withIsolatedPostgres(async ({ url }) => {
			const sql = new SQL(url);

			try {
				await createFrameworkSchemaMigration('0001_framework', { rls: true }).up(sql);
				await createAccountSchemaMigration('0002_account_schema', { rls: true }).up(sql);
				await createBillingSchemaMigration('0003_billing_schema', { rls: true }).up(sql);
				await createWebhooksSchemaMigration('0004_webhooks_schema', { rls: true }).up(sql);
				await createJobFlowMigration('0005_job_flows').up(sql);

				const tables: Array<{ name: string; enabled: boolean; forced: boolean; policies: number }> =
					await sql.unsafe(`
						SELECT c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
							(SELECT count(*)::int FROM pg_policies p
								WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS policies
						FROM pg_class c
						WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
						ORDER BY c.relname`);

				const open = tables.filter((table) => !table.enabled || !table.forced || !table.policies);

				expect(open.map((table) => table.name)).toEqual(SHARED_TABLES);
				expect(tables.length).toBeGreaterThan(SHARED_TABLES.length);

				const policies: Array<{ qual: string | null; with_check: string | null }> =
					await sql.unsafe('SELECT qual, with_check FROM pg_policies');

				for (const { qual, with_check } of policies) {
					expect(`${qual} ${with_check}`).not.toContain('app_bypass_rls');
				}
			} finally {
				await sql.close();
			}
		}, 'rls_inventory'));

	test('generated SQL pins identifier bypass and leaves notes tenant-only', () => {
		const sql = generatedRlsBootstrapSql(
			['notes', 'users'],
			['auth_one_time_tokens', 'sessions', 'api_tokens'],
		);

		expect(sql).not.toMatch(/app[._]bypass_rls/i);
		expect(sql).toContain('app.bypass_identifier');
		expect(sql).toContain('app_bypass_identifier()');
		expect(sql).toContain('id::text = app_bypass_identifier()');
		expect(sql).toContain('email_lookup = app_bypass_identifier()');
		expect(sql).not.toContain(' email = app_bypass_identifier()');
		expect(enableTenantRlsSql('notes')).not.toContain('app_bypass_identifier');
	});
});
