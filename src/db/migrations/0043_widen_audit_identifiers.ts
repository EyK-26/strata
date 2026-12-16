import { auditIdentifierWidthStatements } from '../../core/audit/auditSchema';

import type { Migration } from './types';

const migration: Migration = {
	name: '0043_widen_audit_identifiers',
	async up(db) {
		for (const statement of auditIdentifierWidthStatements('bigint')) {
			await db.unsafe(statement);
		}
	},
	async down(db) {
		for (const statement of auditIdentifierWidthStatements('integer')) {
			await db.unsafe(statement);
		}
	},
};

export default migration;
