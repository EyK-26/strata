import { assertSafeIdentifier, enableTenantRlsSql } from '../../tenant/tenantRlsPolicy.ts';
import { whileTablesEmptySql } from '../migrations/rollbackGuard';
import type { MigrationDatabase, MigrationDownContext } from '../migrations/types.ts';

import { Blueprint } from './blueprint.ts';
import { PostgresGrammar } from './grammars/postgresGrammar.ts';

export type BlueprintCallback = (table: Blueprint) => void;

export type SchemaCallback = (schema: SchemaBuilder) => void | Promise<void>;

class SchemaBuilder {
	readonly #statements: string[] = [];

	create(table: string, callback: BlueprintCallback): this {
		const blueprint = new Blueprint(table, 'create');

		callback(blueprint);
		this.#statements.push(...PostgresGrammar.compile(blueprint));

		return this;
	}

	/**
	 * Create a table whose rows belong to a workspace: a `tenant_id` that defaults to the current
	 * one, forced row-level security and a unique key on `tenant_id` and the primary key.
	 */
	createTenantTable(table: string, callback: BlueprintCallback): this {
		const blueprint = new Blueprint(table, 'create');

		const owner = blueprint
			.foreignId('tenant_id', 'integer')
			.defaultRaw('app_current_tenant_id()')
			.constrained('tenant');

		callback(blueprint);

		if (
			owner.isNullable ||
			owner.foreignKey?.referencesTable !== 'tenant' ||
			owner.foreignKey.referencesColumn !== 'id' ||
			!blueprint.columns.includes(owner) ||
			blueprint.columns.filter((column) => column.name === 'tenant_id').length !== 1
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

		if (!primaryKey.includes('tenant_id')) {
			blueprint.unique(['tenant_id', ...primaryKey]);
		}

		const [create, ...indexes] = PostgresGrammar.compile(blueprint);

		const policy = enableTenantRlsSql(table);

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

		this.#statements.push(
			whileTablesEmptySql({
				tables: [name],
				message: `Cannot roll back ${name} while it contains data.`,
				statements: [`DROP TABLE "${name}"`],
			}),
		);

		return this;
	}

	/** A statement of your own, run in its place among the others. Never put input in it. */
	raw(sql: string): this {
		this.#statements.push(sql);

		return this;
	}

	toSql(): string[] {
		return [...this.#statements];
	}

	/**
	 * Run the collected statements, each of them once. One is taken at a time, so a second call
	 * made meanwhile does not run ahead of the rest, and a failure leaves those behind it.
	 */
	async execute(db: MigrationDatabase): Promise<void> {
		for (let next = this.#statements.shift(); next !== undefined; next = this.#statements.shift()) {
			await db.unsafe(next);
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

export { Schema, SchemaBuilder };
