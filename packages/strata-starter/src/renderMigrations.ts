import type { StarterFeaturePlan } from './featurePlan.ts';

/** Column fragments shared by the generated PostgreSQL schema migrations. */
const SQL_COLUMNS = Object.freeze({
	id: 'SERIAL PRIMARY KEY',
	text: 'TEXT',
	keyText: 'TEXT',
	defaultText: 'TEXT',
	timestamp: 'TIMESTAMPTZ NOT NULL DEFAULT NOW()',
	timestampNull: 'TIMESTAMPTZ',
	bool: 'BOOLEAN NOT NULL DEFAULT FALSE',
});

/** The development-only demo seed: `strata db:seed` or `strata migrate --seed`. */
function renderSeedTs(): string {
	return `import type { SeedContext } from "@getstrata/bootstrap/contracts";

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
	return `import { createFrameworkSchemaMigration } from "@getstrata/core/database/migrations";

// Failed jobs, the audit log and the outbox.
export default createFrameworkSchemaMigration("0001_framework", { rls: ${plan.decisions.rls} });
`;
}

function renderAccountSchemaMigration(plan: StarterFeaturePlan): string {
	return `import { createAccountSchemaMigration } from "@getstrata/bootstrap/auth/accountSchema";

// Every account table, whatever src/config/auth.ts turns on today.
export default createAccountSchemaMigration("0002_account_schema", { rls: ${plan.decisions.rls}${!plan.decisions.rls && plan.decisions.schemaTenants ? ', scim: true' : ''} });
`;
}

export { SQL_COLUMNS, renderAccountSchemaMigration, renderFrameworkSchemaMigration, renderSeedTs };
