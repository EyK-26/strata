import type { StarterFeaturePlan } from './featurePlan.ts';

function renderDatabaseTs(_projectName = 'strata', plan?: StarterFeaturePlan): string {
	const operationsDefault = plan?.decisions.rls
		? `\n    environment.OPERATIONS_DATABASE_URL ??= config.defaults.OPERATIONS_DATABASE_URL;`
		: '';

	return `import type { DatabaseSession, TransactionSession } from "@getstrata/core/database/session";
import { resolveDatabaseOptions } from "@getstrata/bootstrap/databaseCommands";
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
  return resolveDatabaseOptions(databaseEnvironment(environment), { driver: "pgsql" });
}

export async function pingDatabase(selected: DatabaseSession | TransactionSession): Promise<boolean> {
  try {
    await selected.execute({ text: "SELECT 1", params: [] });

    return true;
  } catch {
    return false;
  }
}
`;
}

function renderEnsureDatabaseTs(_projectName: string, plan?: StarterFeaturePlan): string {
	const operations = plan?.decisions.rls
		? ' rls: true, operationsUrl: environment.OPERATIONS_DATABASE_URL,'
		: '';

	return `import { ensureDatabase } from "@getstrata/bootstrap/databaseCommands";
import { isProductionEnv } from "@getstrata/core/runtime/appEnv";
import { databaseEnvironment, databaseOptions } from "./database.ts";

export async function ensureAppDatabase(options: { provision?: boolean; environment?: Readonly<Record<string, string | undefined>> } = {}): Promise<string> {
  const environment = databaseEnvironment(options.environment ?? process.env);

  const connection = databaseOptions(environment);

  return ensureDatabase({ driver: connection.driver, runtimeUrl: connection.url, migrationUrl: environment.MIGRATION_DATABASE_URL,
    password: environment.STRATA_APP_PASSWORD,${operations} production: isProductionEnv(environment), provision: options.provision });
}
`;
}

export { renderDatabaseTs, renderEnsureDatabaseTs };
