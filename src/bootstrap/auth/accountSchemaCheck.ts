import type { Migration } from '@getstrata/core/database/migrations/types';

import { bootRefusal } from '../bootRefusal';

interface Written {
	readonly rls?: unknown;
	readonly scim?: unknown;
}

function written(migration: Migration): Written | undefined {
	const value: unknown = Reflect.get(migration, 'accountSchema');

	return typeof value === 'object' && value !== null ? value : undefined;
}

/**
 * A migration keeps its meaning when configuration changes, so an application that disagrees
 * with the account schema its migrations write is refused. Applications without the
 * framework's account schema are not compared.
 */
export function assertAccountSchemaMatches(
	migrations: readonly Migration[],
	application: { readonly tenancy: 'none' | 'rls'; readonly scim: boolean },
): void {
	const schemas = migrations.flatMap((migration) => {
		const schema = written(migration);

		return schema ? [{ name: migration.name, schema }] : [];
	});

	const base = schemas.find(({ schema }) => typeof schema.rls === 'boolean');

	if (!base) {
		return;
	}

	const schemaTenancy = base.schema.rls ? 'rls' : 'none';

	if (schemaTenancy !== application.tenancy) {
		throw bootRefusal(
			`The application's tenancy is "${application.tenancy}", but migration ${base.name} writes the account schema for tenancy "${schemaTenancy}": set the tenancy to match, or recreate the database from a schema written for "${application.tenancy}".`,
		);
	}

	if (application.scim && !schemas.some(({ schema }) => schema.scim === true)) {
		throw bootRefusal(
			`The auth configuration selects SCIM, but no migration writes its tables: add one with createScimSchemaMigration from "@getstrata/bootstrap/auth/accountSchema" and declare tenant_id on the users model.`,
		);
	}
}
