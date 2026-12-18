import type { StarterFeaturePlan } from './featurePlan.ts';

function renderInitialAdminMigration(plan: StarterFeaturePlan): string | null {
	if (!plan.decisions.initialAdmin) {
		return null;
	}

	return `import { Schema } from "@getstrata/core/database/schema";
import { guardMigrationRollback } from "@getstrata/core/database/migrations";
import type { Migration } from "@getstrata/core/database/migrations/types";

const migration: Migration = {
  name: "0004_initial_admin_provisioning",

  async up(db) {
    await Schema.run(db, "pgsql", schema => {
      schema.create("initial_admin_provisioning", table => {
        table.integer("id").primary();
        table.text("email");
        table.timestamp("provisioned_at").defaultRaw("CURRENT_TIMESTAMP");
      });
    });
  },

  async down(db, context) {
    await guardMigrationRollback(context, {
      hasHistory: async () => (await db.unsafe("SELECT id FROM initial_admin_provisioning")).length > 0,
      message: "Cannot discard a completed initial-admin provisioning claim.",
    });
    await Schema.run(db, "pgsql", schema => { schema.drop("initial_admin_provisioning"); });
  },
};

export default migration;
`;
}

function renderInitialAdminCommand(plan: StarterFeaturePlan): string | null {
	if (!plan.decisions.initialAdmin) {
		return null;
	}

	const tenant = plan.decisions.tenantTable;

	const rls = plan.decisions.rls;

	const placeholder = '$1';

	const fields = [
		'name',
		'email',
		'email_lookup',
		'password',
		'is_admin',
		...(plan.decisions.schemaTenants ? ['tenant_id'] : []),
	];

	const placeholders = fields.map((_, index) => `$${index + 1}`);

	return `import { runInitialAdminCommand } from "@getstrata/cli/initialAdmin";
import { hashPassword } from "@getstrata/core/auth/password";
import { createFieldEncryptionCodec } from "@getstrata/core/crypto/fieldEncryption";
import type { TransactionSession } from "@getstrata/core/database/session";
${rls ? 'import { type LivePostgresRole, POSTGRES_RUNTIME_ROLE_SQL } from "@getstrata/core/tenant/enableTenantRls";\nimport { assertRlsLiveDatabaseRole } from "@getstrata/bootstrap/secretsGuard";\n' : ''}import { accounts } from "../bootstrap/authDirectory.ts";
import { bootstrapApp } from "../bootstrap/createApp.ts";

export async function initialAdminCommand(...args: string[]): Promise<void> {
  await runInitialAdminCommand(args, {
    tenantRequired: ${tenant},
    async provision(input) {
      // Hash before acquiring the database claim; only the official auth helper owns crypto.
      const passwordHash = await hashPassword(input.password);

      // The stored email follows FEATURE_FIELD_ENCRYPTION like every other account write.
      const { email: storedEmail, email_lookup: emailLookup } = accounts.bindEmails(createFieldEncryptionCodec({ ...process.env })).emailColumns(input.email);

      const app = await bootstrapApp({ migrate: false, mode: "command" });

      try {
${
	rls
		? `        await app.invoke({ kind: "command", actor: { kind: "system", policy: "cli.initial-admin-role" } }, async ports => {
          await assertRlsLiveDatabaseRole({ ...process.env }, async () => {
            const rows = await ports.database.execute<LivePostgresRole>({text:POSTGRES_RUNTIME_ROLE_SQL,params:[]});

            return rows[0] ?? null;
          });
        });

        const invoke = app.operations;

        if (!invoke) {
          throw new Error("RLS initial-admin provisioning requires OPERATIONS_DATABASE_URL with a separately validated operations role.");
        }

`
		: ''
}        await ${rls ? 'invoke' : 'app.invoke'}({ kind: "command", actor: { kind: "system", policy: "cli.initial-admin" } }, async ports => {
          const provision = async (db: TransactionSession) => {
          // The singleton primary key serializes bootstrap commands across all tenants/processes.
          await db.execute({text:"INSERT INTO initial_admin_provisioning (id, email) VALUES (1, ${placeholder})",params:[storedEmail]});

          if ((await db.execute({text:"SELECT id FROM users WHERE is_admin = TRUE LIMIT 1",params:[]})).length) {
            throw new Error("An admin already exists.");
          }

          if ((await db.execute({text:"SELECT id FROM users WHERE email_lookup = ${placeholder}",params:[emailLookup]})).length) {
            throw new Error("The account already exists; provisioning never promotes accounts.");
          }
${
	tenant
		? `
          if (!(await db.execute({text:"SELECT id FROM tenant WHERE id = ${placeholder}",params:[input.tenantId]})).length) {
            throw new Error("The tenant does not exist.");
          }
`
		: ''
}
          await db.execute({text:"INSERT INTO users (${fields.join(', ')}) VALUES (${placeholders.join(', ')})",params:[input.name, storedEmail, emailLookup, passwordHash, true${tenant ? ', input.tenantId' : plan.decisions.schemaTenants ? ', 1' : ''}]});
${
	rls
		? `          const owned = await db.execute({
            text: "UPDATE workspace_memberships SET role = 'owner' WHERE tenant_id = $1 AND user_id = (SELECT id FROM users WHERE email_lookup = $2) RETURNING user_id",
            params: [input.tenantId, emailLookup],
          });

          if (owned.length !== 1) {
            throw new Error("Initial workspace membership is missing.");
          }
`
		: ''
}          // Verification and MFA stay unenrolled; normal application flows remain authoritative.
        };

        await ports.database.transaction(provision);
        });
      } finally {
        await app.context.dispose();
      }
    },
  });
  console.log("Initial admin provisioned. Complete email verification and MFA through the application.");
}
`;
}

export { renderInitialAdminCommand, renderInitialAdminMigration };
