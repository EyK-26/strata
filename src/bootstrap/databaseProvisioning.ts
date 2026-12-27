import { isProductionEnv } from '#core/runtime/appEnv';
import {
	ensurePostgresDatabaseAndAppRole,
	grantPostgresAppRolePrivileges,
	openPostgresAdminConnection,
	postgresDatabaseNameFromUrl,
	type PostgresRuntimeGrants,
	postgresUrlUsername,
} from '#core/tenant/enableTenantRls';

import {
	ensureLocalPostgresOperationsRole,
	type LocalOperationsRole,
	resolveLocalOperationsRole,
} from './postgresOperationsRole';

type Environment = Readonly<Record<string, string | undefined>>;

type RuntimeOptions = Parameters<typeof ensurePostgresDatabaseAndAppRole>[0];

/** Internal orchestration; adapters retain the same native ownership and privilege contracts. */
export async function provisionDatabaseRoles(
	options: RuntimeOptions,
	operations?: LocalOperationsRole,
): Promise<void> {
	await ensurePostgresDatabaseAndAppRole(options);

	if (!operations) {
		return;
	}

	const admin = await openPostgresAdminConnection({
		runtimeUrl: options.runtimeUrl,
		migrationUrl: options.migrationUrl,
		production: options.production,
	});

	try {
		await ensureLocalPostgresOperationsRole(admin, operations, { APP_ENV: 'local' });
	} finally {
		await admin.close?.();
	}
}

/**
 * `RLS_UNISOLATED_TABLES`: comma-separated tables that carry a `tenant_id` column but are
 * deliberately readable by every tenant, exempt from the migration's isolation check.
 */
export function sharedPostgresRelations(environment: Environment): string[] {
	return (environment.RLS_UNISOLATED_TABLES ?? '')
		.split(',')
		.map((table) => table.trim())
		.filter(Boolean);
}

/**
 * The refusal of a schema that fails tenant validation. Its names come from the catalog, where
 * a quoted identifier may hold anything, so control and bidirectional characters are escaped
 * before the message reaches a terminal or a log.
 */
export function tenantSchemaFailure(
	problems: readonly { readonly name: string; readonly reason: string }[],
): Error {
	const listed = problems
		.map(({ name, reason }) => `${name} (${reason})`)
		.join(', ')
		.replace(
			/[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
			(unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
		);

	return new Error(
		`PostgreSQL tenant schema validation failed: ${listed}. See docs/workspaces.md.`,
	);
}

/** Migration grants and local operations provisioning share the schema command's connection. */
export async function grantMigrationDatabaseRoles(
	connection: Parameters<typeof grantPostgresAppRolePrivileges>[0],
	runtimeUrl: string,
	environment: Environment,
	{
		role = postgresUrlUsername(runtimeUrl) ?? undefined,
		runtimeGrants,
		provision = true,
	}: {
		/** The runtime role that receives the grants; the one the application connects with. */
		readonly role?: string;
		readonly runtimeGrants?: PostgresRuntimeGrants;
		/** False leaves the local operations role as it is. */
		readonly provision?: boolean;
	},
): Promise<void> {
	await grantPostgresAppRolePrivileges(connection, {
		database: postgresDatabaseNameFromUrl(runtimeUrl),
		role,
		rls: environment.TENANCY_DRIVER === 'rls',
		runtimeGrants,
		unisolatedTables: { exempt: sharedPostgresRelations(environment) },
	});

	if (
		provision &&
		!isProductionEnv(environment) &&
		environment.TENANCY_DRIVER === 'rls' &&
		environment.OPERATIONS_DATABASE_URL?.trim()
	) {
		const operations = resolveLocalOperationsRole({
			runtimeUrl,
			migrationUrl: environment.MIGRATION_DATABASE_URL,
			operationsUrl: environment.OPERATIONS_DATABASE_URL,
		});

		await ensureLocalPostgresOperationsRole(connection, operations, environment);
	}
}
