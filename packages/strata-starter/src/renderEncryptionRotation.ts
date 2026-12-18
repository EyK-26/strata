import type { StarterFeaturePlan } from './featurePlan.ts';

const encryptionRotationMigrationName = '0014_encryption_rotation';

/** The checkpoint table the generated rotation command resumes from. */
function renderEncryptionRotationMigration(plan: StarterFeaturePlan): string | null {
	if (!plan.decisions.users) {
		return null;
	}

	return `import { createFieldEncryptionRotationMigration } from "@getstrata/core/crypto/fieldEncryptionRotation";

// Rotation checkpoints are maintenance state: only the migration${plan.decisions.rls ? ' and operations roles' : ' role and the command'} use them.
export default createFieldEncryptionRotationMigration("${encryptionRotationMigrationName}", "pgsql");
`;
}

/**
 * `strata encryption:rotate`: re-encrypts users' email and MFA secret under the active key,
 * encrypts plaintext emails while FEATURE_FIELD_ENCRYPTION is on, then audits the result.
 */
function renderEncryptionRotationCommand(plan: StarterFeaturePlan): string | null {
	if (!plan.decisions.users) {
		return null;
	}

	const mfa = plan.decisions.mfa;

	const rls = plan.decisions.rls;

	return `import { createFieldEncryptionCodec, resolveFieldEncryptionKeyring } from "@getstrata/core/crypto/fieldEncryption";
import { fieldEncryptionRotationRepository, runFieldEncryptionRotationBatch, type FieldEncryptionRotationOptions } from "@getstrata/core/crypto/fieldEncryptionRotation";
import { BaseRepository } from "@getstrata/core/database/baseRepository";
import { defineRepository } from "@getstrata/core/database/definitions";
import { defineTable } from "@getstrata/core/database/table";
import { bootstrapApp } from "../bootstrap/createApp.ts";

type EncryptedUserColumns = { id: number; email: string; email_lookup: string${mfa ? '; mfa_secret: string | null' : ''} };

/** Only the encrypted columns and their lookup; the batch never reads or writes anything else. */
const encryptedUsers = defineRepository({
  name: "starter.encryptedUsers",
  table: defineTable<EncryptedUserColumns, "id">({ name: "users", primaryKey: "id", columns: ["id", "email", "email_lookup"${mfa ? ', "mfa_secret"' : ''}] }),
  dependencies: [] as const,
  create: (binding) => new BaseRepository(binding),
});

type Fields = FieldEncryptionRotationOptions<EncryptedUserColumns, "id">["fields"];

/**
 * Run with every HTTP process, worker and command stopped, after deploying the keyring to
 * all of them. One run rewrites what the active key did not write, then audits that every
 * row reads under the active key. Rerun it after a failure: committed batches stay done.
 */
export async function encryptionRotationCommand(...args: string[]): Promise<void> {
  if (args.length > 0) {
    throw new Error("Usage: strata encryption:rotate");
  }

  const environment = { ...process.env };

  const configured = resolveFieldEncryptionKeyring(environment);

  if (!configured) {
    throw new Error("encryption:rotate needs KMS_ENCRYPTION_KEYRING.");
  }

  const emailsEncrypted = createFieldEncryptionCodec(environment).isFieldEncryptionEnabled();

  const fields: Fields = [
    ...(emailsEncrypted ? [{ column: "email", purpose: "email", lookupColumn: "email_lookup", plaintext: "encrypt" }] as const : []),${mfa ? '\n    { column: "mfa_secret", purpose: "mfa" },' : ''}
  ];

  if (fields.length === 0) {
    console.log("Nothing to rotate: FEATURE_FIELD_ENCRYPTION is off${mfa ? '' : ' and the app stores no MFA secrets'}.");

    return;
  }

  const keyring = configured.keyring;

  // Distinct per invocation; a rerun starts a fresh pass that skips rows already current.
  const run = Date.now().toString(36);

  const app = await bootstrapApp({ migrate: false, mode: "command", environment, persistence: { repositories: [fieldEncryptionRotationRepository, encryptedUsers] } });

  try {
${
	rls
		? `    // Every tenant's rows at once, through the separately validated operations role.
    const invoke = app.operations;

    if (!invoke) {
      throw new Error("RLS encryption rotation requires OPERATIONS_DATABASE_URL with a separately validated operations role.");
    }

`
		: '    const invoke = app.invoke;\n\n'
}    let changed = 0;

    for (const mode of ["rotate", "audit"] as const) {
      for (let completed = false; !completed;) {
        const batch = await invoke({ kind: "command", actor: { kind: "system", policy: "cli.encryption-rotation" } }, ({ database }) =>
          runFieldEncryptionRotationBatch({
            session: database,
            tenantId: null,
            repository: encryptedUsers,
            runId: \`users-\${mode}-\${run}\`,
            scopeId: "users",
            maintenanceMode: true,
            source: keyring,
            target: keyring,
            fields,
            mode,
            batchSize: 100,
          }));

        changed += batch.changed;
        completed = batch.completed;
      }
    }

    console.log(\`Encryption rotation complete: \${changed} user(s) rewritten, audit passed.\`);
  } finally {
    await app.context.dispose();
  }
}
`;
}

export {
	encryptionRotationMigrationName,
	renderEncryptionRotationCommand,
	renderEncryptionRotationMigration,
};
