import { foreignKeyFromTable } from '@getstrata/core/database/inflection';

import type { FieldSpec } from './fields.ts';
import { migrationColumns } from './renderFields.ts';

interface TableMigration {
	/** The migration's name, also its file name. */
	readonly name: string;
	readonly table: string;
	readonly key: string;
	/** `serial`: an auto-incrementing integer key; `text`: a caller-chosen text key. */
	readonly keyType: 'serial' | 'text';
	/** The declared columns, after the key and the tenant. */
	readonly fields?: readonly FieldSpec[];
	readonly timestamps?: boolean;
	/** RLS: the name of the unique (tenant_id, key) constraint that child tables reference. */
	readonly tenantKey?: string;
}

function defineMigrationSource(name: string, up: string, down: string): string {
	return `import { defineMigration } from "@getstrata/core/database/migrations";

export default defineMigration({
  name: "${name}",

${up}

${down}
});
`;
}

/**
 * The create-table migration of the generators, through the schema builder. Rollback refuses
 * while the table holds rows; `migrate:fresh` drops it.
 */
function renderTableMigration(migration: TableMigration): string {
	const { table, key, tenantKey } = migration;

	const columns = [
		migration.keyType === 'text'
			? `table.text("${key}").primary();`
			: key === 'id'
				? 'table.id();'
				: `table.id("${key}");`,
		...(tenantKey
			? [
					'table.foreignId("tenant_id", "integer").defaultRaw("app_current_tenant_id()").constrained("tenant");',
				]
			: []),
		...migrationColumns(migration.fields ?? [], tenantKey !== undefined),
		...(migration.timestamps ? ['table.timestamps();'] : []),
		...(tenantKey
			? [
					'// Foreign keys bypass row-level security. A child table references this one within',
					key === 'id' && migration.keyType === 'serial'
						? `// its tenant: table.foreignId("${foreignKeyFromTable(table)}", "integer").constrainedToTenant("${table}").`
						: `// its tenant: declare a foreign key on ["tenant_id", "${foreignKeyFromTable(table)}"] targeting ["tenant_id", "${key}"].`,
					`table.unique(["tenant_id", "${key}"], "${tenantKey}");`,
				]
			: []),
	];

	return defineMigrationSource(
		migration.name,
		`  up(schema) {
    schema.create("${table}", (table) => {
${columns.map((line) => `      ${line}`).join('\n')}
    });${tenantKey ? `\n    schema.enableTenantRls("${table}");` : ''}
  },`,
		`  down(schema, _db, context) {
    // Refuses while ${table} holds rows; migrate:fresh drops it.
    schema.dropIfEmpty("${table}", context);
  },`,
	);
}

interface AlterMigration {
	readonly name: string;
	readonly table: string;
	/** `add`: up adds the columns and down drops them; `drop`: the reverse. */
	readonly operation: 'add' | 'drop';
	readonly fields: readonly FieldSpec[];
	/** The table's rows belong to a tenant. */
	readonly tenant: boolean;
}

function renderAlterMigration(migration: AlterMigration): string {
	const { table, fields, operation } = migration;

	const alter = (lines: readonly string[]) => `    schema.table("${table}", (table) => {
${lines.map((line) => `      ${line}`).join('\n')}
    });`;

	const add = alter(migrationColumns(fields, migration.tenant));

	const drop = alter(fields.map(({ name }) => `table.dropColumn("${name}");`));

	const required = fields.some((spec) => !spec.nullable && spec.default === undefined);

	const note = required
		? '    // PostgreSQL refuses a required column while the table holds rows: give it a\n    // .default(...) or make it nullable.\n'
		: '';

	const [up, down] = operation === 'add' ? [add, drop] : [drop, add];

	return defineMigrationSource(
		migration.name,
		`  up(schema) {
${operation === 'add' ? note : ''}${up}
  },`,
		`  down(schema) {
${operation === 'drop' ? note : ''}${down}
  },`,
	);
}

export type { AlterMigration, TableMigration };
export { renderAlterMigration, renderTableMigration };
