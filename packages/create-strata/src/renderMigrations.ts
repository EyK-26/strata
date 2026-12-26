import type { StarterFeaturePlan } from './featurePlan.ts';

/** The development-only demo seed: `strata db:seed` or `strata migrate --seed`. */
function renderSeedTs(): string {
	return `import type { SeedContext } from "@getstrata/framework/application";

/** Development data: run by \`strata db:seed\`, which refuses production and staging. */
export default async function seed({ accounts }: SeedContext) {
  await accounts.create({
    name: "Demo User",
    email: "demo@example.com",
    password: "StrataDemo!ChangeMe",
    verified: true,
  });
}
`;
}

function renderFrameworkSchemaMigration(plan: StarterFeaturePlan): string {
	return `import {
  createFrameworkSchemaMigration,
} from "@getstrata/framework/migrations";

// Failed jobs, the audit log and the outbox.
export default createFrameworkSchemaMigration("0001_framework", { rls: ${plan.decisions.rls} });
`;
}

function renderAccountSchemaMigration(plan: StarterFeaturePlan): string {
	return `import { createAccountSchemaMigration } from "@getstrata/framework/migrations";

// Every account table, whatever src/config/auth.ts turns on today.
export default createAccountSchemaMigration("0002_account_schema", { rls: ${plan.decisions.rls}${!plan.decisions.rls && plan.decisions.schemaTenants ? ', scim: true' : ''} });
`;
}

export { renderAccountSchemaMigration, renderFrameworkSchemaMigration, renderSeedTs };
