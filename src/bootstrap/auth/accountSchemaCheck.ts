import type { Migration } from '#core/database/migrations/types';

import { bootRefusal } from '../bootRefusal';

/** Whether the account schema a migration writes has workspaces; undefined for any other migration. */
function writtenRls(migration: Migration): boolean | undefined {
	const schema: unknown = Reflect.get(migration, 'accountSchema');

	const rls: unknown =
		typeof schema === 'object' && schema !== null ? Reflect.get(schema, 'rls') : undefined;

	return typeof rls === 'boolean' ? rls : undefined;
}

/**
 * A migration keeps its meaning when configuration changes, so an application that disagrees
 * with the account schema its migrations write is refused. Applications without the
 * framework's account schema are not compared.
 */
export function assertAccountSchemaMatches(
	migrations: readonly Migration[],
	workspaces: boolean,
): void {
	const base = migrations.find((migration) => writtenRls(migration) !== undefined);

	if (!base) {
		return;
	}

	if (writtenRls(base) !== workspaces) {
		throw bootRefusal(
			workspaces
				? `The application has workspaces, but migration ${base.name} writes the account schema without them: remove \`workspaces\` from the definition, or recreate the database from a schema written with \`rls: true\`.`
				: `The application has no workspaces, but migration ${base.name} writes the account schema with them: set \`workspaces\` in the definition, or recreate the database from a schema written with \`rls: false\`.`,
		);
	}
}
