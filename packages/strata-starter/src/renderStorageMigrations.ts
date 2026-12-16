import { auditIdentifierWidthStatements } from '../../../src/core/audit/auditSchema.ts';
import { outboxRetentionIndexSql } from '../../../src/core/events/outbox/migration.ts';

function renderStorageMigration(
	name: string,
	up: readonly string[],
	down: readonly string[],
): string {
	const render = (statements: readonly string[]) =>
		statements.map((sql) => `    await db.unsafe(${JSON.stringify(sql)});`).join('\n');

	return `import type { Migration } from "@getstrata/core/database/migrations/types";

const migration: Migration = {
  name: "${name}",
  async up(db) {
${render(up)}
  },
  async down(db) {
${render(down)}
  },
};

export default migration;
`;
}

const auditWidthMigrationName = '0010_widen_audit_identifiers';

const outboxRetentionMigrationName = '0011_index_outbox_retention';

function renderAuditWidthMigration(): string {
	return renderStorageMigration(
		auditWidthMigrationName,
		auditIdentifierWidthStatements('bigint'),
		auditIdentifierWidthStatements('integer'),
	);
}

function renderOutboxRetentionMigration(): string {
	return renderStorageMigration(
		outboxRetentionMigrationName,
		[outboxRetentionIndexSql],
		['DROP INDEX IF EXISTS strata_outbox_retention'],
	);
}

export {
	auditWidthMigrationName,
	outboxRetentionMigrationName,
	renderAuditWidthMigration,
	renderOutboxRetentionMigration,
};
