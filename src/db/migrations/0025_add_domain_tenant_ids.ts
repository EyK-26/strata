import type { Migration } from './types';

const migration: Migration = {
	name: '0025_add_domain_tenant_ids',
	async up(db) {
		for (const tableName of ['project', 'task', 'comment', 'webhook']) {
			await db.unsafe(
				`ALTER TABLE ${tableName} ADD COLUMN tenant_id INTEGER NOT NULL REFERENCES tenant(id)`,
				[],
			);
			await db.unsafe(`CREATE INDEX idx_${tableName}_tenant_id ON ${tableName}(tenant_id)`, []);
		}
	},
	async down(db) {
		await db.unsafe(`ALTER TABLE webhook DROP COLUMN IF EXISTS tenant_id`, []);
		await db.unsafe(`ALTER TABLE comment DROP COLUMN IF EXISTS tenant_id`, []);
		await db.unsafe(`ALTER TABLE task DROP COLUMN IF EXISTS tenant_id`, []);
		await db.unsafe(`ALTER TABLE project DROP COLUMN IF EXISTS tenant_id`, []);
	},
};

export default migration;
