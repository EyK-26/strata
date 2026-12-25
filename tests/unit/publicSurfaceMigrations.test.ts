/** A feature of the public API that writes tables comes with the migration that creates them. */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Migration } from '@getstrata/core/database/migrations/types';

import * as migrations from '../../packages/strata-framework/src/migrations';

type Factory = (name: string, options?: { rls?: boolean }) => Migration;

const FEATURES: ReadonlyArray<readonly [feature: string, factory: Factory, tables: string]> = [
	[
		'failed jobs, durable listeners and audit events',
		migrations.createFrameworkSchemaMigration,
		'audit_log failed_job strata_outbox_delivery strata_outbox_event',
	],
	['job flows', migrations.createJobFlowMigration, 'strata_job_flow'],
	[
		'accounts',
		migrations.createAccountSchemaMigration,
		'api_tokens auth_external_identities auth_one_time_tokens auth_passkey_challenges auth_passkeys auth_saml_assertions auth_saml_requests initial_admin_provisioning sessions tenant users workspace_invitation_mail workspace_invitations workspace_memberships workspace_removals',
	],
	['SCIM', migrations.createScimSchemaMigration, 'auth_scim_profiles tenant'],
	[
		'billing',
		migrations.createBillingSchemaMigration,
		'stripe_customer_workspace stripe_webhook_event subscription',
	],
	['webhooks', migrations.createWebhooksSchemaMigration, 'webhook_deliveries webhooks'],
	[
		'field encryption rotation',
		migrations.createFieldEncryptionRotationMigration,
		'strata_encryption_rotation',
	],
];

async function createdBy(factory: Factory): Promise<ReadonlySet<string>> {
	const statements: string[] = [];

	const db = {
		async unsafe(sql: string) {
			statements.push(sql);

			return [];
		},
	};

	// The job flow table is scoped by itself, and its factory takes no option for it.
	await (
		factory === migrations.createJobFlowMigration
			? factory('probe')
			: factory('probe', { rls: true })
	).up(db);

	return new Set(
		[...statements.join('\n').matchAll(/CREATE TABLE (?:IF NOT EXISTS )?"?(\w+)/g)].map(
			(match) => match[1] ?? '',
		),
	);
}

test.each(FEATURES)('%s: its migration creates its tables', async (_feature, factory, tables) => {
	const created = await createdBy(factory);

	expect(tables.split(' ').filter((table) => !created.has(table))).toEqual([]);
});

test('every table the framework writes belongs to a feature above', async () => {
	const written = new Set<string>();

	const root = join(import.meta.dir, '../../src');

	for (const file of new Bun.Glob('{core,bootstrap}/**/*.ts').scanSync(root)) {
		// The migration runner keeps its own record, the schema builder writes the tables it is given,
		// and testing copies an application's tables.
		if (
			file === 'core/database/migrations/runner.ts' ||
			file.startsWith('core/database/schema/') ||
			file.startsWith('bootstrap/testing/')
		) {
			continue;
		}

		for (const match of readFileSync(join(root, file), 'utf8').matchAll(
			/(?:CREATE TABLE (?:IF NOT EXISTS )?|schema\.create\(\s*)["'`]?([^\s"'`(]+)/g,
		)) {
			written.add(match[1] ?? '');
		}
	}

	const covered = new Set(FEATURES.flatMap(([, , tables]) => tables.split(' ')));

	expect(written.size).toBeGreaterThan(covered.size / 2);
	// The rotation creates its table by a variable; its name is listed above.
	written.delete('checkpointTable.name,');
	expect([...written].filter((table) => !covered.has(table))).toEqual([]);
});
