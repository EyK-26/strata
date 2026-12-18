import type { MigrationDatabase } from '../migrations/types.ts';
import { assertPostgresDriver, type PostgresDriver } from '../sqlDialects.ts';

import { Blueprint } from './blueprint.ts';
import { PostgresGrammar } from './grammars/postgresGrammar.ts';

type BlueprintCallback = (table: Blueprint) => void;

type SchemaCallback = (schema: SchemaBuilder) => void | Promise<void>;

/** Migrations written by earlier releases pass `'pgsql'`; anything else is rejected. */
function acceptLegacyDriver(driver: PostgresDriver | undefined): void {
	if (driver !== undefined) {
		assertPostgresDriver(driver);
	}
}

class SchemaBuilder {
	readonly #statements: string[] = [];

	/** The optional `'pgsql'` argument is accepted for code written by earlier releases. */
	constructor(driver?: PostgresDriver) {
		acceptLegacyDriver(driver);
	}

	create(table: string, callback: BlueprintCallback): this {
		const blueprint = new Blueprint(table, 'create');

		callback(blueprint);
		this.#statements.push(...PostgresGrammar.compile(blueprint));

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
	/** The optional `'pgsql'` argument is accepted for code written by earlier releases. */
	static builder(driver?: PostgresDriver): SchemaBuilder {
		return new SchemaBuilder(driver);
	}

	static run(db: MigrationDatabase, callback: SchemaCallback): Promise<void>;
	/** The form migrations written by earlier releases use; `driver` must be `'pgsql'`. */
	static run(
		db: MigrationDatabase,
		driver: PostgresDriver,
		callback: SchemaCallback,
	): Promise<void>;
	static async run(
		db: MigrationDatabase,
		...args: [SchemaCallback] | [PostgresDriver, SchemaCallback]
	): Promise<void> {
		if (args.length > 1) {
			assertPostgresDriver(args[0]);
		}

		const callback = args.length > 1 ? args[1] : args[0];

		if (typeof callback !== 'function') {
			throw new TypeError('Schema.run() needs a callback that receives the schema builder.');
		}

		const schema = new SchemaBuilder();

		await callback(schema);
		await schema.execute(db);
	}
}

/** The optional `'pgsql'` argument is accepted for code written by earlier releases. */
function createSchemaBuilder(
	db: MigrationDatabase,
	driver?: PostgresDriver,
): SchemaBuilder & { commit(): Promise<void> } {
	const builder = Schema.builder(driver);

	return Object.assign(builder, {
		async commit(): Promise<void> {
			await builder.execute(db);
		},
	});
}

export type { BlueprintCallback, SchemaCallback };
export { createSchemaBuilder, Schema, SchemaBuilder };
