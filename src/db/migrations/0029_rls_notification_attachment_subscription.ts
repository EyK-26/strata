import { enableTenantRlsSql } from '../../core/tenant/enableTenantRls';

import type { Migration } from './types';

const TENANT_TABLES = ['notification', 'task_attachment', 'subscription'] as const;

const migration: Migration = {
	name: '0029_rls_notification_attachment_subscription',
	async up(db) {
		for (const tableName of TENANT_TABLES) {
			await db.unsafe(enableTenantRlsSql(tableName));
		}
	},
	async down(db) {
		for (const tableName of [...TENANT_TABLES].reverse()) {
			await db.unsafe(`DROP POLICY IF EXISTS tenant_isolation ON ${tableName}`);
		}
	},
};

export default migration;
