import { isProductionEnv } from '@getstrata/core/runtime/appEnv';
import {
	ensurePostgresDatabaseAndAppRole,
	grantPostgresAppRolePrivileges,
	openPostgresAdminConnection,
	postgresDatabaseNameFromUrl,
	type PostgresRuntimeGrants,
	postgresUrlUsername,
} from '@getstrata/core/tenant/enableTenantRls';

import {
	ensureLocalPostgresOperationsRole,
	type LocalOperationsRole,
	resolveLocalOperationsRole,
} from './postgresOperationsRole';

type Environment = Readonly<Record<string, string | undefined>>;

type NativeProvisioning = {
	ensureRuntime: typeof ensurePostgresDatabaseAndAppRole;
	grantRuntime: typeof grantPostgresAppRolePrivileges;
	openAdmin: typeof openPostgresAdminConnection;
};

type RuntimeOptions = Parameters<typeof ensurePostgresDatabaseAndAppRole>[0];

const DML = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const;

/**
 * Applications generated before runtime grants were declared pass none. Their tables keep
 * the grants the framework used to hard-code for the starter's tables, so upgrading the
 * framework changes no privilege. Apps declare their own grants instead (`runtimeGrants`).
 */
const UNDECLARED_STARTER_RUNTIME_GRANTS: PostgresRuntimeGrants = Object.freeze({
	auth_passkey_challenges: { privileges: DML, forced: true },
	auth_passkeys: { privileges: DML, forced: true },
	initial_admin_provisioning: null,
	// Stripe event ids are global; the runtime only records that an id was applied.
	stripe_webhook_event: { privileges: ['INSERT'], shared: true },
	subscription: { privileges: ['SELECT'], forced: true },
	users: { privileges: DML, forced: true },
	webhook_deliveries: { privileges: ['INSERT'] },
	webhooks: { privileges: ['SELECT'] },
	workspace_memberships: { privileges: DML, forced: true },
});

/** The application's declaration, or the starter's earlier grants when it declares none. */
export function applicationRuntimeGrants(
	declared: PostgresRuntimeGrants | undefined,
): PostgresRuntimeGrants {
	return declared ?? UNDECLARED_STARTER_RUNTIME_GRANTS;
}

/** Internal orchestration; adapters retain the same native ownership and privilege contracts. */
export async function provisionDatabaseRoles(
	options: RuntimeOptions,
	operations?: LocalOperationsRole,
	native: Partial<NativeProvisioning> = {},
): Promise<void> {
	await (native.ensureRuntime ?? ensurePostgresDatabaseAndAppRole)(options);

	if (!operations) {
		return;
	}

	const admin = await (native.openAdmin ?? openPostgresAdminConnection)({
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
function unisolatedTableExemptions(environment: Environment): string[] {
	return (environment.RLS_UNISOLATED_TABLES ?? '')
		.split(',')
		.map((table) => table.trim())
		.filter(Boolean);
}

/** Migration grants and local operations provisioning share the schema command's connection. */
export async function grantMigrationDatabaseRoles(
	connection: Parameters<typeof grantPostgresAppRolePrivileges>[0],
	runtimeUrl: string,
	environment: Environment,
	native: Partial<NativeProvisioning> = {},
	runtimeGrants?: PostgresRuntimeGrants,
): Promise<void> {
	await (native.grantRuntime ?? grantPostgresAppRolePrivileges)(connection, {
		database: postgresDatabaseNameFromUrl(runtimeUrl),
		role: postgresUrlUsername(runtimeUrl) ?? undefined,
		rls: environment.TENANCY_DRIVER === 'rls',
		runtimeGrants: applicationRuntimeGrants(runtimeGrants),
		unisolatedTables: { exempt: unisolatedTableExemptions(environment) },
	});

	if (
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
