import { Schema } from '../../framework/public-api.ts';

import type { Migration } from './types';

const migration: Migration = {
	name: '0011_create_audit_logs',
	async up(db) {
		await Schema.run(db, (schema) => {
			schema.create('audit_log', (table) => {
				table.bigId();
				table.foreignId('user_id', 'bigint').nullable().constrained('users').nullOnDelete();
				table.string('action');
				table.string('subject_type');
				table.bigInteger('subject_id').nullable();
				table.jsonb('payload').defaultRaw("'{}'::jsonb");
				table.jsonb('previous_payload').nullable();
				table.string('ip_address').nullable();
				table.string('user_agent').nullable();
				table.string('checksum').nullable();
				table.integer('tenant_id').nullable();
				table.string('trace_id').nullable();
				table.timestamp('created_at').defaultRaw('NOW()');
				table.timestamp('exported_at').nullable();
				table.index(['created_at'], { name: 'idx_audit_log_created_at', order: 'desc' });
				table.index(['tenant_id'], { name: 'idx_audit_log_tenant_id' });
				table.partialIndex(['exported_at'], 'exported_at IS NULL', 'idx_audit_log_exported_at');
			});
		});
	},
	async down(db) {
		await Schema.run(db, (schema) => {
			schema.drop('audit_log');
		});
	},
};

export default migration;
