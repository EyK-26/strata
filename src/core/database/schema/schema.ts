import type { MigrationDatabase } from '../migrations/types.ts';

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
