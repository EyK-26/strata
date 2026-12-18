import { Schema, type SchemaBuilder } from '../schema/schema';

import type { Migration, MigrationDatabase, MigrationDownContext } from './types';

interface MigrationDeclaration {
	readonly name: string;
	/** Applies to both up and down. Defaults to one transaction per migration. */
	readonly transactional?: boolean;
	readonly up: (schema: SchemaBuilder, db: MigrationDatabase) => void | Promise<void>;
	readonly down: (
		schema: SchemaBuilder,
		db: MigrationDatabase,
		context?: MigrationDownContext,
	) => void | Promise<void>;
}

/** The runner owns the database; declarations describe only schema changes. */
function defineMigration(declaration: MigrationDeclaration): Migration {
	const { name, up, down, transactional } = declaration;

	if (
		typeof name !== 'string' ||
		!name.trim() ||
		typeof up !== 'function' ||
		typeof down !== 'function' ||
		(transactional !== undefined && typeof transactional !== 'boolean')
	) {
		throw new TypeError(
			'Migrations require a name, up/down callbacks and an optional boolean transactional flag.',
		);
	}

	return Object.freeze({
		name,
		...(transactional === undefined ? {} : { transactional }),
		up: async (db: MigrationDatabase) => Schema.run(db, (schema) => up(schema, db)),
		down: async (db: MigrationDatabase, context?: MigrationDownContext) =>
			Schema.run(db, (schema) => down(schema, db, context)),
	});
}

export type { MigrationDeclaration };
export { defineMigration };
