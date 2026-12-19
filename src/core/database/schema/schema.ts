import { assertSafeIdentifier, enableTenantRlsSql } from '../../tenant/tenantRlsPolicy.ts';
import type { MigrationDatabase, MigrationDownContext } from '../migrations/types.ts';

import { Blueprint } from './blueprint.ts';
import { PostgresGrammar } from './grammars/postgresGrammar.ts';

type BlueprintCallback = (table: Blueprint) => void;

type SchemaCallback = (schema: SchemaBuilder) => void | Promise<void>;

class SchemaBuilder {
	readonly #statements: string[] = [];

	create(table: string, callback: BlueprintCallback): this {
		const blueprint = new Blueprint(table, 'create');

		callback(blueprint);
		this.#statements.push(...PostgresGrammar.compile(blueprint));

		return this;
	}

	/** Create a tenant-owned table with forced RLS and a tenant-qualified key. */
	createTenantTable(table: string, callback: BlueprintCallback, tenantColumn = 'tenant_id'): this {
		const blueprint = new Blueprint(table, 'create');

		const owner = blueprint.foreignId(tenantColumn).constrained('tenant');

		callback(blueprint);

		if (
			owner.isNullable ||
			owner.foreignKey?.referencesTable !== 'tenant' ||
			owner.foreignKey.referencesColumn !== 'id' ||
			!blueprint.columns.includes(owner) ||
			blueprint.columns.filter((column) => column.name === tenantColumn).length !== 1
		) {
			throw new TypeError(
				'A tenant table requires one non-null tenant identifier referencing tenant.id.',
			);
		}

		const primaryKey =
			blueprint.primaryKey ??
			blueprint.columns.filter((column) => column.isPrimary).map((column) => column.name);

		if (!primaryKey.length) {
			throw new TypeError('A tenant table requires a primary key.');
		}

		if (!primaryKey.includes(tenantColumn)) {
			blueprint.unique([tenantColumn, ...primaryKey]);
		}

		const [create, ...indexes] = PostgresGrammar.compile(blueprint);

		const policy = enableTenantRlsSql(table, tenantColumn);

		// Run table creation and policy installation as a single PostgreSQL command batch.
		this.#statements.push(`${create};\n${policy}`, ...indexes);

		return this;
	}

	table(table: string, callback: BlueprintCallback): this {
		const blueprint = new Blueprint(table, 'alter');

		callback(blueprint);
		this.#statements.push(...PostgresGrammar.compile(blueprint));

		return this;
	}

	drop(table: string): this {
		const blueprint = new Blueprint(table, 'drop');

		this.#statements.push(...PostgresGrammar.compile(blueprint));

		return this;
	}

	/**
	 * Enable and force row-level security on `table`: its rows are visible and writable only
	 * where `tenant_id` equals the current tenant. Needs a `tenant_id` column and the
	 * `app_current_tenant_id()` function of a tenancy application.
	 */
	enableTenantRls(table: string, tenantColumn = 'tenant_id'): this {
		this.#statements.push(enableTenantRlsSql(table, tenantColumn));

		return this;
	}

	/**
	 * Drop `table` only while it holds no rows, so a rollback never discards data. The check
	 * locks the table and reads it with row security off: rows a policy would hide still count,
	 * and a role that row security applies to fails instead of seeing an empty table. With the
	 * `fresh` context of `migrate:fresh`, which resets the whole database, it drops the table.
	 */
	dropIfEmpty(table: string, context?: MigrationDownContext): this {
		const name = assertSafeIdentifier(table);

		if (context?.operation === 'fresh') {
			this.#statements.push(`DROP TABLE "${name}"`);

			return this;
		}

		// Row security is off for the check only: consecutive downs share one transaction, so a
		// transaction-wide setting would reach every later down of the batch.
		this.#statements.push(`DO $rollback$
DECLARE
  previous text := current_setting('row_security');
BEGIN
  PERFORM set_config('row_security', 'off', true);
  LOCK TABLE "${name}" IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM "${name}") THEN
    RAISE EXCEPTION 'Cannot roll back ${name} while it contains data.';
  END IF;
  DROP TABLE "${name}";
  PERFORM set_config('row_security', previous, true);
END
$rollback$`);

		return this;
	}

	toSql(): string[] {
		return [...this.#statements];
	}

	async execute(db: MigrationDatabase): Promise<void> {
		for (const statement of this.#statements) {
			await db.unsafe(statement);
		}
	}
}

// biome-ignore lint/complexity/noStaticOnlyClass: public facade; migrations call Schema.run() and Schema.builder().
class Schema {
	static builder(): SchemaBuilder {
		return new SchemaBuilder();
	}

	static async run(db: MigrationDatabase, callback: SchemaCallback): Promise<void> {
		if (typeof callback !== 'function') {
			throw new TypeError('Schema.run() needs a callback that receives the schema builder.');
		}

		const schema = new SchemaBuilder();

		await callback(schema);
		await schema.execute(db);
	}
}

function createSchemaBuilder(db: MigrationDatabase): SchemaBuilder & { commit(): Promise<void> } {
	const builder = Schema.builder();

	return Object.assign(builder, {
		async commit(): Promise<void> {
			await builder.execute(db);
		},
	});
}

export type { BlueprintCallback, SchemaCallback };
export { createSchemaBuilder, Schema, SchemaBuilder };
