import { Schema } from '../../framework/public-api.ts';

import type { Migration } from './types';

const migration: Migration = {
	name: '0042_index_failed_job_failed_at',
	async up(db) {
		await Schema.run(db, 'pgsql', (schema) => {
			schema.table('failed_job', (table) => {
				table.index(['failed_at'], { name: 'idx_failed_job_failed_at' });
			});
		});
	},
	async down(db) {
		await Schema.run(db, 'pgsql', (schema) => {
			schema.table('failed_job', (table) => {
				table.dropIndex('idx_failed_job_failed_at');
			});
		});
	},
};

export default migration;
