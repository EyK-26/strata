import { foreignKeyFromTable } from '#core/database/inflection';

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
	/** RLS: the rows belong to a workspace. */
	readonly tenant?: boolean;
}

function defineMigrationSource(name: string, up: string, down: string): string {
	return `import { defineMigration } from "@getstrata/framework/database";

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
	const { table, key, tenant = false } = migration;

	const columns = [
		migration.keyType === 'text'
			? `table.text("${key}").primary();`
			: key === 'id'
				? 'table.id();'
				: `table.id("${key}");`,
		...migrationColumns(migration.fields ?? [], tenant),
		...(migration.timestamps ? ['table.timestamps();'] : []),
		...(tenant
			? [
					'// Foreign keys bypass row-level security. A child table references this one within',
					key === 'id' && migration.keyType === 'serial'
						? `// its workspace: table.foreignId("${foreignKeyFromTable(table)}", "integer").constrainedToTenant("${table}").`
						: `// its workspace: declare a foreign key on ["tenant_id", "${foreignKeyFromTable(table)}"] targeting ["tenant_id", "${key}"].`,
				]
			: []),
	];

	return defineMigrationSource(
		migration.name,
		`  up(schema) {
    schema.${tenant ? 'createTenantTable' : 'create'}("${table}", (table) => {
${columns.map((line) => `      ${line}`).join('\n')}
    });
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

export type { TableMigration };
export { renderAlterMigration, renderTableMigration };
