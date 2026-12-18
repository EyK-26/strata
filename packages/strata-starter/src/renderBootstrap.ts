import {
	defaultDatabaseUrl,
	defaultMigrationDatabaseUrl,
	defaultOperationsDatabaseUrl,
} from './databaseDefaults.ts';
import { starterCredentialTables, type StarterFeaturePlan } from './featurePlan.ts';

function renderConfigTs(plan: StarterFeaturePlan, projectName: string): string {
	const { layers, decisions } = plan;

	const defaults = {
		DATABASE_URL: defaultDatabaseUrl(projectName),
		MIGRATION_DATABASE_URL: defaultMigrationDatabaseUrl(projectName),
		...(decisions.rls
			? { OPERATIONS_DATABASE_URL: defaultOperationsDatabaseUrl(projectName) }
			: {}),
		CACHE_DRIVER: layers.cache,
		QUEUE_DRIVER: layers.queue,
		MAIL_DRIVER: layers.mail,
		// The framework enforces both unless they are "false". A container never sees .env, so
		// the application's choice lives here, where every environment reads it.
		FEATURE_EMAIL_VERIFICATION: String(decisions.emailVerification),
		FEATURE_MFA: String(decisions.mfa),
	};

	return `/** Application choices; secrets and deployment values belong in the environment. */
export default ${JSON.stringify({ frontend: layers.frontend, tenancy: layers.tenancy, metrics: layers.extras.metrics, defaults }, null, 2)} as const;
`;
}

function renderCreateAppTs(plan: StarterFeaturePlan): string {
	return `import { applicationRoutes, defineApp, readyAfterMigration, type BootstrappedApp, type BootstrapOptions } from "@getstrata/bootstrap/application";
import { resolve } from "node:path";
import config from "../config/app.ts";
import paths from "../../strata.config.ts";
import { databaseOptions } from "./database.ts";
import { createStarterAuthServices, STARTER_AUTH_SERVICES } from "./auth.ts";
import { modelDefinitions${plan.decisions.workTracker ? ', repositoryDefinitions' : ''} } from "../models/register.ts";
import { apiRoutes } from "../routes/api.ts";
import { webRoutes } from "../routes/web.ts";
import { policies } from "../policies/register.ts";
import { migrate } from "../db/migrate.ts";
import { listeners } from "../outbox/registry.ts";
import { ensureAppDatabase } from "./ensureDatabase.ts";
${plan.decisions.workTracker ? 'import { WORK_TRACKER_OUTBOX } from "../domain/workTracker.ts";\n' : ''}${plan.decisions.serverViews ? 'import { renderPage } from "../../resources/js/render.tsx";\n' : ''}
const { bootstrapApp, createApp, createAppServer } = defineApp({
  ...config,
  root: resolve(import.meta.dir, "../.."),
  modulesDirectory: paths.modulesDirectory,${plan.decisions.serverViews ? '\n  renderPage,' : ''}
  database: databaseOptions,
  auth: { create: createStarterAuthServices, token: STARTER_AUTH_SERVICES },
  models: modelDefinitions,
  policies,
  routes: applicationRoutes({ api: apiRoutes, web: webRoutes }),${plan.decisions.workTracker ? '\n  repositories: repositoryDefinitions,' : ''}
  migrate,
  ensureDatabase: ensureAppDatabase,
  outbox: { listeners${plan.decisions.workTracker ? ', token: WORK_TRACKER_OUTBOX' : ''} },
  health: readyAfterMigration("0001_starter_schema"),
});

export { bootstrapApp, createApp, createAppServer };
export type { BootstrappedApp, BootstrapOptions };
`;
}

function renderServerTs(): string {
	return `import { serveApplication } from "@getstrata/bootstrap/application";
import { createAppServer } from "./createApp.ts";

// A boot failure prints its message and exits with status 1.
await serveApplication(() => createAppServer({ migrate: false }), { exitOnFailure: true });
`;
}

function renderStrataConfigTs(): string {
	return `export default {
  application: "./src/bootstrap/createApp.ts",
  server: "./src/bootstrap/server.ts",
  schedule: "./src/bootstrap/schedule.ts",
  modulesDirectory: "./src/modules",
  commands: "./src/cli/register.ts",
  migrate: "./src/db/migrate.ts",
  fresh: "./src/db/fresh.ts",
};
`;
}

function renderOutboxRegistryTs(plan: StarterFeaturePlan): string {
	const workTracker = plan.decisions.workTracker;

	return `import type { DurableListener } from "@getstrata/core/events/outbox";
${workTracker ? 'import { workTrackerListener } from "../domain/workTracker.ts";\n' : ''}
/** Add listeners before publishing. An empty registry can run, and publish rejects unknown events. */
const listeners: readonly DurableListener[] = [${workTracker ? 'workTrackerListener' : ''}];

export { listeners };
`;
}

function renderScheduleTs(plan: StarterFeaturePlan): string {
	const tables = starterCredentialTables(plan);

	// Every starter has account tables, so credential pruning is always scheduled.
	const pruning = `\n    authCredentialPruning: { invoke: app.${plan.decisions.rls ? 'operations' : 'invoke'}, tables: ${JSON.stringify(tables)} },`;

	return `import { createAppSchedule } from "@getstrata/bootstrap/schedule";
import type { BootstrappedApp } from "./createApp.ts";

export function createSchedule(app: Pick<BootstrappedApp, "invoke" | "auditExport"${plan.decisions.rls ? ' | "operations"' : ''}>, environment: Readonly<Record<string, string | undefined>>) {
  return createAppSchedule({
    invoke: app.invoke,
    auditExport: app.auditExport,
    environment,${pruning}
  });
}
`;
}

/** A single application-owned policy map; route factories can use policyResource for typed keys. */
function renderPoliciesRegisterTs(): string {
	return `import { definePolicies } from "@getstrata/core/auth/policy";

// Import your policy classes here and add resource keys to this map.
// Use policyResource(policies, "resource") in routes for checked resource names.
const policies = definePolicies({});

export { policies };
`;
}

export {
	renderConfigTs,
	renderCreateAppTs,
	renderOutboxRegistryTs,
	renderPoliciesRegisterTs,
	renderScheduleTs,
	renderServerTs,
	renderStrataConfigTs,
};
