import type { DatabaseConnectionOptions } from '@getstrata/core/database/session';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';
import type { PostgresRuntimeGrants } from '@getstrata/core/tenant/enableTenantRls';

import { bootRefusal } from '../bootRefusal';
import { ensureDatabase, resolveDatabaseOptions } from '../databaseCommands';

type Environment = Readonly<Record<string, string | undefined>>;

/** The runtime connection the environment names. */
function environmentDatabase(env: Environment): DatabaseConnectionOptions {
	if (!env.APP_DATABASE_URL?.trim() && !env.DATABASE_URL?.trim()) {
		throw bootRefusal(
			'Missing required settings: DATABASE_URL. Set them in .env (see .env.example) or the environment.',
		);
	}

	return resolveDatabaseOptions(env);
}

/** Prepare the roles and database the environment's URLs name, when asked to. */
function environmentProvisioning(tenancy: 'none' | 'rls') {
	return async ({
		provision,
		beforeMigration,
		environment = {},
		runtimeGrants,
	}: {
		provision: boolean;
		beforeMigration?: boolean;
		environment?: Environment;
		runtimeGrants?: PostgresRuntimeGrants;
	}): Promise<string> =>
		ensureDatabase({
			runtimeUrl: environmentDatabase(environment).url,
			migrationUrl: environment.MIGRATION_DATABASE_URL,
			password: environment.STRATA_APP_PASSWORD,
			production: isProductionEnv(environment),
			provision,
			beforeMigration,
			...(tenancy === 'rls'
				? {
						rls: true,
						operationsUrl: environment.OPERATIONS_DATABASE_URL,
						runtimeGrants,
						sharedRelations: environment.RLS_UNISOLATED_TABLES?.split(',')
							.map((table) => table.trim())
							.filter(Boolean),
					}
				: {}),
		});
}

export { environmentDatabase, environmentProvisioning };
