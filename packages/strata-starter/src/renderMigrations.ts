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

/** The development-only demo seed: `bun run db:seed:demo` or `strata migrate --seed`. */
function renderSeedTs(plan: StarterFeaturePlan): string {
	const verifyOn = plan.decisions.emailVerification;

	const rlsOn = plan.decisions.rls;

	const imports = `import { createFieldEncryptionCodec } from "@getstrata/core/crypto/fieldEncryption";
import { createUserFactory } from "./factories/UserFactory.ts";
import { accounts } from "../bootstrap/createApp.ts";
import { User } from "../models/User.ts";
`;

	const tenant = !plan.decisions.schemaTenants
		? ''
		: `
    const [homeTenant] = await selected.execute<{ id: number }>({
      text: "SELECT id FROM tenant WHERE id = 1",
      params: [],
    });

    if (!homeTenant) {
      throw new Error("Default workspace is unavailable. Run bun strata migrate first.");
    }
`;

	const users = `
    const users = selected.model(User);

    const email = "demo@example.com";

    const { emailColumns, emailWhere } = accounts.bindEmails(createFieldEncryptionCodec(environment));

    if (await users.where(emailWhere(email)).first()) {
      return false;
    }

    const factory = await createUserFactory("StrataDemo!ChangeMe", ${plan.decisions.schemaTenants ? 'homeTenant.id, ' : ''}values => users.create({}, values), emailColumns);

    ${rlsOn ? 'const demo = ' : ''}await factory.create({ name: "Demo User", email, is_admin: false${verifyOn ? ', email_verified_at: selected.dialect.timestampValue(new Date())' : ''} });${
			rlsOn
				? `

    await selected.execute({
      text: "INSERT INTO workspace_memberships (tenant_id, user_id, role, status) VALUES ($1, $2, 'member', 'active')",
      params: [homeTenant.id, demo.id],
    });`
				: ''
		}

    return true;`;

	// Seeders use the application’s registered models, including their observers.
	const applicationImports = rlsOn
		? `import { bootstrapApp } from "../bootstrap/createApp.ts";
import { type LivePostgresRole, POSTGRES_RUNTIME_ROLE_SQL } from "@getstrata/core/tenant/enableTenantRls";
import { assertRlsLiveDatabaseRole } from "@getstrata/bootstrap/secretsGuard";
`
		: `import { bootstrapApp } from "../bootstrap/createApp.ts";
`;

	const openApplication = `  const app = await bootstrapApp({ migrate: false, mode: "command", environment });`;

	const invocation = rlsOn
		? `    await app.invoke({kind:"command",actor:{kind:"system",policy:"starter-demo-seed-role"}}, async ({database}) => {
      await assertRlsLiveDatabaseRole(environment, async () => {
        const rows = await database.execute<LivePostgresRole>({text:POSTGRES_RUNTIME_ROLE_SQL,params:[]});

        return rows[0] ?? null;
      });
    });

    const invoke = app.operations;

    if (!invoke) {
      throw new Error("RLS demo seeding requires OPERATIONS_DATABASE_URL with a separately validated operations role.");
    }`
		: `    const invoke = app.invoke;`;

	return `${imports}${applicationImports}
import type { DatabaseSession, TransactionSession } from "@getstrata/core/database/session";
import { isProductionEnv } from "@getstrata/core/runtime/appEnv";
import { databaseEnvironment } from "../bootstrap/database.ts";

/** An explicit development-only command owns its own canonical Application. */
export async function seed(input: Readonly<Record<string, string | undefined>> = process.env) {
  const environment = databaseEnvironment(input);

  if (isProductionEnv(environment)) {
    throw new Error("Demo seeding is disabled in production and staging.");
  }

${openApplication}

  try {
${invocation}

    const created = await invoke({kind:"command",actor:{kind:"system",policy:"starter-demo-seed"}}, ({database}) => {
      const writeSeed = async (selected: DatabaseSession | TransactionSession) => {${tenant}${users}
      };

      return database.transaction(writeSeed);
    });

    console.log(created ? "Created demo@example.com." : "Skipped demo seed because demo@example.com already exists.");
  } finally {
    await app.application.stop();
  }
}

if (import.meta.main) {
  try {
    await seed();
  } catch (error) {
    // One line, like the strata CLI; --verbose prints the error with its causes and stack.
    console.error(
      process.argv.includes("--verbose")
        ? error
        : error instanceof Error
          ? error.message
          : String(error),
    );
    process.exitCode = 1;
  }
}
`;
}

function renderAccountSchemaMigration(plan: StarterFeaturePlan): string {
	return `import { createAccountSchemaMigration } from "@getstrata/bootstrap/auth/accountSchema";

// Every account table, whatever src/config/auth.ts turns on today.
export default createAccountSchemaMigration("0001_account_schema", { rls: ${plan.decisions.rls}${!plan.decisions.rls && plan.decisions.schemaTenants ? ', scim: true' : ''} });
`;
}

function renderOutboxMigration(plan: StarterFeaturePlan): string {
	return `import { createOutboxMigration } from "@getstrata/core/events/outbox";

export default createOutboxMigration("0002_outbox", { rls: ${plan.decisions.rls} });
`;
}

export { SQL_COLUMNS, renderAccountSchemaMigration, renderOutboxMigration, renderSeedTs };
