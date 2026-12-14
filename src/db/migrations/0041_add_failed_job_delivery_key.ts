import { Schema } from '../../framework/public-api.ts';

import type { Migration } from './types';

const migration: Migration = {
	name: '0041_add_failed_job_delivery_key',
	async up(db) {
		await Schema.run(db, 'pgsql', (schema) => {
			schema.table('failed_job', (table) => {
				table.text('delivery_key').nullable().unique();
			});
		});
	},
	async down(db) {
		await Schema.run(db, 'pgsql', (schema) => {
			schema.table('failed_job', (table) => {
				table.dropColumn('delivery_key');
			});
		});
	},
};

export default migration;
