# Field encryption and key rotation

Configure `KMS_ENCRYPTION_KEYRING` as a JSON object:

```json
{
	"version": 2,
	"activeKeyId": "2026-12",
	"encryptionKeys": { "2026-12": "<private 32-byte hex or canonical base64>" },
	"lookupKey": "<separate private 32-byte hex or canonical base64>"
}
```

Generate each key independently, for example with `openssl rand -hex 32`. Store actual values in your secret provider, never source control or logs. The lookup key must differ from every retained encryption key. Bootstrap and `secrets:check` reject malformed, oversized, unknown or obsolete configuration without printing it. `KMS_ENCRYPTION_KEY`, `legacyV1Key` and `writeVersion` are unsupported. No v1 ciphertext or plaintext MFA fallback is supported.

The keyring is optional when both field encryption and MFA are disabled. Enabling either feature requires it, including in local development. A configured keyring enables email encryption by default; `FEATURE_FIELD_ENCRYPTION=false` explicitly keeps plaintext email writes and lookups. Generated MFA apps set that flag to false and receive random, independent local encryption and lookup keys per generation. Keep those local keys with the local database; replacing them makes existing encrypted MFA data unreadable. Supply independently managed production keys. MFA always encrypts regardless of the email flag and never accepts stored plaintext.

## Email encryption in generated apps

Generated apps with accounts store every address through one codec, which the account
services build from the environment at boot: registration, sign-in, password reset, email
verification, SSO (GitHub, OIDC, SAML), SCIM, the initial administrator command, the demo
seeder and the user factory. `users.email` holds the address, and `users.email_lookup` holds
what lookups, the unique constraint and the RLS identifier match:

| `FEATURE_FIELD_ENCRYPTION`          | `users.email`          | `users.email_lookup`             |
| ----------------------------------- | ---------------------- | -------------------------------- |
| `false`, or unset without a keyring | the normalized address | the normalized address           |
| `true`, or unset with a keyring     | an `enc:v2:` envelope  | HMAC-SHA256 under the lookup key |

Reads decrypt through the same codec, so sessions, SCIM and mail see the address. Code that
writes users itself gets the column values from the account services:
`services.accounts.emailColumns(email)` for an insert or update, `emailWhere(email)` for a
query and `emailIdentifier(email)` for `withAuthIdentifier`. Both columns are `NOT NULL`, so a
write that skips them fails instead of storing an address no lookup finds.
`defineAccountDirectory({ ..., emailLookup: true })` declares the column; an account
directory without it refuses to boot while email encryption is on.

### Turning email encryption on

1. Deploy the keyring to every process, then stop HTTP processes, workers and commands.
2. Set `FEATURE_FIELD_ENCRYPTION=true` and run `bun strata encryption:rotate`. It encrypts
   every plaintext address with the active key and sets its keyed lookup, re-encrypts what an
   older key wrote, rotates MFA secrets, then audits that every row reads under the active key.
   An RLS app runs it on `OPERATIONS_DATABASE_URL`. Rerun it after a failure: committed batches
   stay done and a new pass skips current rows.
3. Start the processes again with the flag set.

Rows written before step 2 are not found by email while the flag is on, which is why writers
stop first. Turning the flag off again is not supported once addresses are encrypted: plaintext
lookups no longer match the keyed values, so sign-in by email stops finding those accounts.
To leave encryption, restore a plaintext backup taken before step 2.

## Encryption and lookup contracts

The `@getstrata/core/crypto/fieldEncryption` subpath provides `createFieldEncryptionKeyring` and owner-local email codecs. The primitive takes 1–32 retained AES-256 keys as 32-byte Uint8Arrays, an active key ID and the distinct lookup key. It copies key bytes at construction and returns an immutable API. IDs and purposes contain 1–64 ASCII letters, digits, underscores or hyphens. Never reuse an ID for different material. Environment changes after construction do not change a running owner's keys.

Writes use `enc:v2:<key-id>:<base64 payload>`, a random 96-bit nonce and a full 128-bit AES-256-GCM tag. Associated data is `strata:field:v2:<key-id>:<purpose>`. Email uses purpose `email`; MFA uses `mfa`. Key ID, purpose, IV, ciphertext and tag are authenticated. Reads select only the identified retained key; there is no key guessing. Unknown versions, missing keys, noncanonical/truncated payloads and authentication failures reject with sanitized errors.

Email lookup normalizes with trim/lowercase and uses HMAC-SHA256 with the separate lookup key. The primitive `lookup(value)` expects already normalized input. Changing the active encryption key does not change lookup hashes, account lookup or uniqueness. **Pin lookupKey across encryption-key rotations.** Do not toggle the email feature flag while rotating encrypted indexes. Successful reads never rewrite records.

## Encryption-key rotation

Generate a new encryption key under a new ID, retain all keys needed for existing records/backups, and deploy that retained map to every HTTP process, worker and command before making the new ID active. Keep lookupKey unchanged. A process holding the retained map reads records under either key ID, so nothing is rewritten automatically; the rotation command below re-encrypts under the active key. Rollback must retain every key ID already written. Retiring a key requires an inventory of live records, soft-deleted records, backups and exports; changing configuration alone cannot prove it is safe.

## Explicit maintenance tooling

The `@getstrata/core/crypto/fieldEncryptionRotation` subpath exports `createFieldEncryptionRotationMigration(name, { rls? })`, `fieldEncryptionRotationRepository` and `runFieldEncryptionRotationBatch(options)`. Auth boot does not create tables or rewrite records. This is maintenance-only tooling, not online re-encryption. Generated apps with accounts already use it: migration `0014_encryption_rotation` creates the checkpoint table, and `bun strata encryption:rotate` rotates the account fields through the `accountCommands` that `defineApp` returns when `auth.accounts` names the account directory. For another table, follow the same steps.

1. Add the checkpoint table in a migration:

   ```ts
   import { createFieldEncryptionRotationMigration } from '@getstrata/core/crypto/fieldEncryptionRotation';

   export default createFieldEncryptionRotationMigration('0015_encryption_rotation');
   ```

   Pass `{ rls: true }` only to run batches inside one tenant's scope; the generated command
   leaves the table unscoped and runs on the operations role instead.

2. Define a repository over the primary key and the encrypted columns, and register it with
   the checkpoint repository when you boot the command. A batch can only use repositories the
   app registered; an unregistered one fails, and the error's `cause` reads `Repository is not registered in this application.`

```ts
import { resolveFieldEncryptionKeyring } from '@getstrata/core/crypto/fieldEncryption';
import {
	fieldEncryptionRotationRepository,
	runFieldEncryptionRotationBatch,
} from '@getstrata/core/crypto/fieldEncryptionRotation';
import { BaseRepository } from '@getstrata/core/database/baseRepository';
import { defineRepository } from '@getstrata/core/database/definitions';
import { defineTable } from '@getstrata/core/database/table';

import { bootstrapApp } from '../bootstrap/createApp.ts';

type Contact = { id: number; email: string; email_lookup: string };

const contacts = defineRepository({
	name: 'app.encryptedContacts',
	table: defineTable<Contact, 'id'>({
		name: 'contacts',
		primaryKey: 'id',
		columns: ['id', 'email', 'email_lookup'],
	}),
	dependencies: [] as const,
	create: (binding) => new BaseRepository(binding),
});

export async function rotateContacts(): Promise<void> {
	const environment = { ...process.env };

	const keyring = resolveFieldEncryptionKeyring(environment)?.keyring;

	if (!keyring) {
		throw new Error('Rotation needs KMS_ENCRYPTION_KEYRING.');
	}

	const app = await bootstrapApp({
		migrate: false,
		mode: 'command',
		environment,
		persistence: { repositories: [fieldEncryptionRotationRepository, contacts] },
	});

	const run = Date.now().toString(36);

	try {
		// RLS apps: app.operations, the separately validated operations role.
		const invoke = app.operations ?? app.invoke;

		for (const mode of ['rotate', 'audit'] as const) {
			for (let completed = false; !completed;) {
				const batch = await invoke(
					{ kind: 'command', actor: { kind: 'system', policy: 'cli.contact-rotation' } },
					({ database }) =>
						runFieldEncryptionRotationBatch({
							session: database,
							tenantId: null,
							repository: contacts,
							runId: `contacts-${mode}-${run}`,
							scopeId: 'contacts',
							maintenanceMode: true,
							source: keyring,
							target: keyring,
							fields: [
								{
									column: 'email',
									purpose: 'email',
									lookupColumn: 'email_lookup',
									plaintext: 'encrypt',
								},
							],
							mode,
							batchSize: 100,
						}),
				);

				completed = batch.completed;
			}
		}
	} finally {
		const stopped = await app.application.stop();
		if (!stopped.successful) throw new Error('Application shutdown failed.');
	}
}
```

Register the function as a command in `src/cli/register.ts`.

A field encrypts plaintext values only with `plaintext: 'encrypt'`, and only in `rotate` mode;
its lookup column may then hold nothing yet, the normalized value or the target lookup.
Without the option, and always in `audit` mode, a plaintext value fails the batch with
`Reason: Unencrypted field.`

Stop admission and drain all writers before invoking it. `maintenanceMode: true` asserts that writers have stopped; it provides no authorization or distributed admission control. Use an authorized administrative database session. For RLS with a tenant-scoped checkpoint table, install the framework tenancy helpers first, create the checkpoint migration with `rls: true`, and run one batch in the owned session's explicit tenant scope. The helper does not enumerate tenants or enable bypass.

Pass a bound repository, unique runId, stable scopeId, explicit field descriptors with purpose and optional lookupColumn, source/target keyrings, and batchSize (1–500). For ordinary encryption-key rotation, both keyrings use the same lookup key. A deliberate lookup-key replacement requires stopped writers, an explicit maintenance migration of every affected index and coordinated configuration promotion. It must never happen as a side effect of changing activeKeyId.

Only nonnegative safe integer primary keys are supported. Each batch projects declared fields, includes soft-deleted records, preserves NULLs and unrelated columns, checks original/stored values, and commits updates with its durable cursor. Failed records are not skipped. Decryption, storage, uniqueness, concurrency or cancellation failures roll back the batch and throw `Encryption rotation batch failed; resume using its persisted checkpoint.`, which names the rotation's own reason (for example ` Reason: Incompatible lookup.`) and keeps the underlying error as `cause`; resume from the persisted checkpoint. A lost commit acknowledgement can be uncertain, so inspect/resume the checkpoint rather than assuming rollback. AbortSignal is cooperative between SQL operations; configure database/network timeouts too. The message never includes row IDs, SQL, ciphertext or secrets; the `cause` is the original error, so log it only where database errors may be logged.

While writers remain stopped, use a fresh runId with `mode: 'audit'` and source equal to target to verify every declared table, tenant and field is readable/queryable without historical live keys. Completed checkpoints describe only their frozen run, not future writes or backups. Verify account lookup, uniqueness and MFA under the promoted runtime configuration before resuming traffic. Keep historical backup keys until their dependent copies expire or are explicitly migrated; test restores in isolation. Never attach a backup to incompatible live lookup configuration.

## Rehearsing a fenced deployment

Maintain a record of the application revision, key IDs, credential roles, writer inventory,
scope and recovery checkpoints. Keep actual key material in the secret provider.

1. Distribute the retained key map with the previous key still active. Confirm the
   configuration revision on every reader and every process that may later become a writer.
2. Stop ingress and drain HTTP, workers, scheduled tasks, administrative commands and other
   writers. Prevent restarts or job admission during maintenance. Include connection poolers,
   alternate roles, privileged application lanes and any external writer in the fence. On
   PostgreSQL, disabling login for a dedicated runtime role leaves existing sessions alive.
   Verify drain or terminate the remaining sessions for the affected database and confirm
   stale clients cannot reconnect. Generated RLS commands validate the restricted runtime
   login during boot before using the operations role for rotation. If the fence revokes the
   runtime login, give the maintenance process a separately provisioned restricted login
   or a fresh credential for the fenced role. Keep both maintenance credentials scoped to
   that process while the fence holds.
3. Promote the active ID with the retained map and the original lookup key. Run
   `bun strata encryption:rotate` while the fence holds. After an interruption or an
   uncertain commit, inspect the checkpoint, correct its cause and rerun. Record the
   completed rotation and fresh audit. Keep admission closed if any writer scope or audit
   is unverified.
4. Confirm lookups and MFA through an isolated canary using the promoted configuration
   before reopening general traffic. If rolling back after any new writes, keep every
   written key readable. Repeat the writer drain before changing the active ID or running
   additional maintenance.
5. Rehearse restore with the target environment's actual backup and WAL procedures in
   an isolated database. Record the restore point, measured recovery time, recovered data
   and which historical key IDs the restoration needs. Review live storage, replicas,
   backups and exports before retiring keys, and record independent security approval for
   the procedure.

Build the candidate packages with `bun run build:packages` and start a local PostgreSQL
test service before running the rehearsal.

```sh
scripts/with-host-env.sh bun scripts/verify-encryption-rollout.ts
```

The generated RLS fixture uses its own database and dedicated roles. The rehearsal verifies
reader-first loading, a revoked runtime writer session, denied reconnection with stale
credentials, a committed first batch followed by failure, and successful resume using
the historical key. Independent HTTP processes verify account lookup and MFA before
rotation, after rollback with both keys retained, and after a fresh audit with only the
promoted live key. The fixture uses synthetic keys and data. Deployment still requires
its own writer and credential inventory, backup restore drill and recorded approval.
