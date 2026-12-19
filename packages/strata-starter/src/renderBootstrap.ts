import {
	defaultDatabaseUrl,
	defaultMigrationDatabaseUrl,
	defaultOperationsDatabaseUrl,
} from './databaseDefaults.ts';
import { starterCredentialTables, type StarterFeaturePlan } from './featurePlan.ts';

function renderConfigTs(plan: StarterFeaturePlan, projectName: string): string {
	const { layers, decisions } = plan;

	const defaults = {
		APP_KEY_PREFIX: projectName,
		DATABASE_URL: defaultDatabaseUrl(projectName),
		MIGRATION_DATABASE_URL: defaultMigrationDatabaseUrl(projectName),
		...(decisions.rls
			? { OPERATIONS_DATABASE_URL: defaultOperationsDatabaseUrl(projectName) }
			: {}),
		CACHE_DRIVER: layers.cache,
		QUEUE_DRIVER: layers.queue,
		MAIL_DRIVER: layers.mail,
		// Every feature chosen at generation lives here, where every environment reads it: a
		// container never sees .env. The environment can still override each one.
		// Production refuses any other value; stating it here keeps it out of the Dockerfile.
		AUTH_DEV_HEADERS: 'false',
		FEATURE_EMAIL_VERIFICATION: String(decisions.emailVerification),
		FEATURE_MFA: String(decisions.mfa),
		FEATURE_REGISTRATION: String(layers.registration === true),
		...(decisions.token ? { FEATURE_API_TOKENS: 'true', API_TOKEN_DEFAULT_EXPIRY_DAYS: '30' } : {}),
		...(decisions.github || decisions.oidc ? { FEATURE_OAUTH: 'true' } : {}),
		...(decisions.scim ? { FEATURE_SCIM: 'true' } : {}),
		...(layers.extras.billing ? { FEATURE_BILLING: 'true' } : {}),
		...(layers.extras.webhooks ? { FEATURE_WEBHOOKS: 'true' } : {}),
	};

	return `/** Application choices; secrets and deployment values belong in the environment. */
export default ${JSON.stringify({ frontend: layers.frontend, tenancy: layers.tenancy, metrics: layers.extras.metrics, defaults }, null, 2)} as const;
`;
}

/**
 * Guests have no account, so the hostname picks their workspace. Production serves workspace 1
 * on the APP_URL host; every other host answers 403. Outside production guests use workspace 1.
 */
const PUBLIC_TENANCY = `
  // Guest pages (/, /login, /register) run in the workspace their hostname maps to.
  // Map each public hostname to its workspace id; unknown hosts answer 403.
  createPublicTenancy: ({ environment }) => {
    if (!isProductionEnv(environment)) {
      return undefined; // Outside production every guest uses workspace 1.
    }

    const approved = new Map([[new URL(String(environment.APP_URL)).hostname, 1]]);

    return { resolveTenantId: async (hostname) => approved.get(hostname) ?? null };
  },`;

function renderCreateAppTs(plan: StarterFeaturePlan): string {
	return `import { applicationRoutes, defineApp, type BootstrappedApp, type BootstrapOptions } from "@getstrata/bootstrap/application";
import { resolve } from "node:path";
import config from "../config/app.ts";
import paths from "../../strata.config.ts";
import { databaseOptions } from "./database.ts";
import { createStarterAuthServices, STARTER_AUTH_SERVICES } from "./auth.ts";
import { accounts } from "./authDirectory.ts";
import { modelDefinitions } from "../models/register.ts";
import { apiRoutes } from "../routes/api.ts";
import { webRoutes } from "../routes/web.ts";
import { policies } from "../policies/register.ts";
${plan.decisions.rls ? 'import { runtimeGrants } from "../db/runtimeGrants.ts";\n' : ''}import { listeners${plan.layers.extras.webhooks ? ', OUTBOX_PUBLISHER' : ''} } from "../outbox/registry.ts";
import { ensureAppDatabase } from "./ensureDatabase.ts";
${plan.decisions.rls ? 'import { isProductionEnv } from "@getstrata/core/runtime/appEnv";\nimport { resolveTenant } from "@getstrata/core/tenant/resolveTenant";\n' : ''}${plan.decisions.serverViews ? 'import { renderPage } from "../../resources/js/render.tsx";\n' : ''}
// \`strata migrate\`, \`auth:provision-admin\` and \`encryption:rotate\` run what this returns.
const {
  accountCommands,
  bootstrapApp,
  checkEnvironment,
  createApp,
  createAppServer,
  migrations,
} = defineApp({
  ...config,
  root: resolve(import.meta.dir, "../.."),
  modulesDirectory: paths.modulesDirectory,${plan.decisions.serverViews ? '\n  renderPage,' : ''}
  database: databaseOptions,
  auth: { create: createStarterAuthServices, token: STARTER_AUTH_SERVICES, accounts, signedUrls: true${plan.decisions.cookie ? '' : ', session: false'}${plan.decisions.initialAdmin ? ', initialAdmin: true' : ''} },
  models: modelDefinitions,
  policies,
  routes: applicationRoutes({ api: apiRoutes, web: webRoutes }),
  migrations: { directory: "src/db/migrations"${plan.decisions.rls ? ', runtimeGrants' : ''} },
  ensureDatabase: ensureAppDatabase,
  outbox: { listeners${plan.layers.extras.webhooks ? ', token: OUTBOX_PUBLISHER' : ''} },
${
	plan.decisions.rls
		? `
  resolveTenant: (database, id) => resolveTenant(database, id, { activeOnly: true }),${PUBLIC_TENANCY}`
		: ''
}
});

export {
  accountCommands,
  bootstrapApp,
  checkEnvironment,
  createApp,
  createAppServer,
  migrations,
};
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
	return `import config from "./src/config/app.ts";

export default {
  application: "./src/bootstrap/createApp.ts",
  server: "./src/bootstrap/server.ts",
  schedule: "./src/bootstrap/schedule.ts",
  modulesDirectory: "./src/modules",
  commands: "./src/cli/register.ts",
  seed: "./src/db/seed.ts",
  capabilities: {
    views: config.frontend.startsWith("react"),
    redisQueue: (process.env.QUEUE_DRIVER ?? config.defaults.QUEUE_DRIVER).trim() === "redis",
  },
};
`;
}

function renderOutboxRegistryTs(plan: StarterFeaturePlan): string {
	const webhook = plan.layers.extras.webhooks;

	return `import type { DurableListener${webhook ? ', SqlOutbox' : ''} } from "@getstrata/core/events/outbox";
${
	webhook
		? `import { createServiceToken } from "@getstrata/core/contracts/token";
import { webhookListener } from "../webhooks/dispatchWebhook.ts";

export const OUTBOX_PUBLISHER = createServiceToken<Pick<SqlOutbox, "publish">>("application.outbox");
`
		: ''
}
/** Register a listener for each event you publish. */
const listeners: readonly DurableListener[] = [${webhook ? 'webhookListener' : ''}];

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
    invoke: app.invoke,${plan.decisions.rls ? '\n    operations: app.operations,' : ''}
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
