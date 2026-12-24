import { Schema } from '../../framework/public-api.ts';

import type { Migration } from './types';

const migration: Migration = {
	name: '0008_create_failed_jobs',
	async up(db) {
		await Schema.run(db, (schema) => {
			schema.create('failed_job', (table) => {
				table.id();
				table.string('job_name');
				table.jsonb('payload');
				table.text('exception');
				table.timestamp('failed_at').defaultRaw('NOW()');
				// Every writer records a failure under its logical job id; replay needs it.
				table.text('job_id');
				table.text('handoff').nullable();
				table.text('delivery_key').nullable().unique();
				table.index(['job_name'], { name: 'idx_failed_job_name' });
				table.index(['failed_at'], { name: 'idx_failed_job_failed_at' });
			});
		});
	},
	async down(db) {
		await Schema.run(db, (schema) => {
			schema.drop('failed_job');
		});
	},
};

export default migration;
