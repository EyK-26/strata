import type { StarterFeaturePlan } from './featurePlan.ts';

function renderDatabaseTs(_projectName = 'strata', plan?: StarterFeaturePlan): string {
	const operationsDefault = plan?.decisions.rls
		? `\n    environment.OPERATIONS_DATABASE_URL ??= config.defaults.OPERATIONS_DATABASE_URL;`
		: '';

	return `import { resolveDatabaseOptions } from "@getstrata/bootstrap/databaseCommands";
import { isProductionEnv } from "@getstrata/core/runtime/appEnv";
import config from "../config/app.ts";

export function databaseEnvironment(input: Readonly<Record<string, string | undefined>> = process.env) {
  const environment = { ...input };

  if (!isProductionEnv(environment) && !environment.APP_DATABASE_URL?.trim() && !environment.DATABASE_URL?.trim()) {
    environment.DATABASE_URL = config.defaults.DATABASE_URL;
    environment.MIGRATION_DATABASE_URL ??= config.defaults.MIGRATION_DATABASE_URL;${operationsDefault}
  }

  return Object.freeze(environment);
}

/** Copy configuration once at composition; opening and closing belong to the Application. */
export function databaseOptions(environment: Readonly<Record<string, string | undefined>> = process.env) {
  return resolveDatabaseOptions(databaseEnvironment(environment));
}
`;
}

function renderEnsureDatabaseTs(_projectName: string, plan?: StarterFeaturePlan): string {
	const operations = plan?.decisions.rls
		? ' rls: true, operationsUrl: environment.OPERATIONS_DATABASE_URL, runtimeGrants: options.runtimeGrants, sharedRelations: environment.RLS_UNISOLATED_TABLES?.split(",").map(table => table.trim()).filter(Boolean),'
		: '';

	return `import { ensureDatabase } from "@getstrata/bootstrap/databaseCommands";
import { isProductionEnv } from "@getstrata/core/runtime/appEnv";
import { databaseEnvironment, databaseOptions } from "./database.ts";${plan?.decisions.rls ? '\nimport type { PostgresRuntimeGrants } from "@getstrata/core/tenant/enableTenantRls";' : ''}

export async function ensureAppDatabase(options: { provision?: boolean; beforeMigration?: boolean; environment?: Readonly<Record<string, string | undefined>>${plan?.decisions.rls ? '; runtimeGrants?: PostgresRuntimeGrants' : ''} } = {}): Promise<string> {
  const environment = databaseEnvironment(options.environment ?? process.env);

  const connection = databaseOptions(environment);

  return ensureDatabase({ runtimeUrl: connection.url, migrationUrl: environment.MIGRATION_DATABASE_URL,
    password: environment.STRATA_APP_PASSWORD,${operations} production: isProductionEnv(environment), provision: options.provision, beforeMigration: options.beforeMigration });
}
`;
}

export { renderDatabaseTs, renderEnsureDatabaseTs };
