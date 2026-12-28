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
	tenancy: 'none' | 'rls',
): void {
	const base = migrations.find((migration) => writtenRls(migration) !== undefined);

	if (!base) {
		return;
	}

	const schemaTenancy = writtenRls(base) ? 'rls' : 'none';

	if (schemaTenancy !== tenancy) {
		throw bootRefusal(
			`The application's tenancy is "${tenancy}", but migration ${base.name} writes the account schema for tenancy "${schemaTenancy}": set the tenancy to match, or recreate the database from a schema written for "${tenancy}".`,
		);
	}
}
