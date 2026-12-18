import type { Migration } from './types';

function widenTo(type: 'bigint' | 'integer'): readonly string[] {
	return [
		`ALTER TABLE audit_log
  ALTER COLUMN id TYPE ${type},
  ALTER COLUMN user_id TYPE ${type},
  ALTER COLUMN subject_id TYPE ${type}`,
		`ALTER SEQUENCE audit_log_id_seq AS ${type}`,
	];
}

const migration: Migration = {
	name: '0043_widen_audit_identifiers',
	async up(db) {
		for (const statement of widenTo('bigint')) {
			await db.unsafe(statement);
		}
	},
	async down(db) {
		for (const statement of widenTo('integer')) {
			await db.unsafe(statement);
		}
	},
};

export default migration;
