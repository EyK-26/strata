import { Schema } from '../../framework/public-api.ts';

import type { Migration } from './types';

const migration: Migration = {
	name: '0031_create_sessions',
	async up(db) {
		await Schema.run(db, (schema) => {
			schema.create('sessions', (table) => {
				table.string('id').primary();
				table.foreignId('user_id', 'integer').constrained('users').cascadeOnDelete();
				table.timestamp('expires_at');
				table.text('user_agent').nullable();
				table.text('ip_address').nullable();
				table.timestamp('last_active_at').nullable();
				table.index(['user_id'], { name: 'idx_sessions_user_id' });
				table.index(['expires_at'], { name: 'idx_sessions_expires_at' });
			});
		});
	},
	async down(db) {
		await Schema.run(db, (schema) => {
			schema.drop('sessions');
		});
	},
};

export default migration;
