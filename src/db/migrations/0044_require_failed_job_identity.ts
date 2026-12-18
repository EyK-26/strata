import type { Migration } from './types';

/** Every writer records a failure under its logical job id; replay needs it. */
const migration: Migration = {
	name: '0044_require_failed_job_identity',
	async up(db) {
		await db.unsafe('ALTER TABLE failed_job ALTER COLUMN job_id SET NOT NULL');
	},
	async down(db) {
		await db.unsafe('ALTER TABLE failed_job ALTER COLUMN job_id DROP NOT NULL');
	},
};

export default migration;
