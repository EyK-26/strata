import { foreignKeyFromTable } from '@getstrata/core/database/inflection';

interface TableMigration {
	/** The migration's name, also its file name. */
	readonly name: string;
	readonly table: string;
	readonly key: string;
	/** `serial`: an auto-incrementing integer key; `text`: a caller-chosen text key. */
	readonly keyType: 'serial' | 'text';
	/** Adds the `name VARCHAR(120) NOT NULL` column of a module resource. */
	readonly nameColumn?: boolean;
	readonly timestamps?: boolean;
	/** RLS: the name of the unique (tenant_id, key) constraint that child tables reference. */
	readonly tenantKey?: string;
}

/**
 * The create-table migration of `make:model -m` and `make:module`, through the schema builder.
 * Rollback refuses while the table holds rows; `migrate:fresh` drops it.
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
		...(migration.nameColumn ? ['table.string("name", 120);'] : []),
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

	return `import { defineMigration } from "@getstrata/core/database/migrations";

export default defineMigration({
  name: "${migration.name}",

  up(schema) {
    schema.create("${table}", (table) => {
${columns.map((line) => `      ${line}`).join('\n')}
    });${tenantKey ? `\n    schema.enableTenantRls("${table}");` : ''}
  },

  down(schema, _db, context) {
    // Refuses while ${table} holds rows; migrate:fresh drops it.
    schema.dropIfEmpty("${table}", context);
  },
});
`;
}

export type { TableMigration };
export { renderTableMigration };
