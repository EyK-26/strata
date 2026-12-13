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

## Encryption and lookup contracts

The `@getstrata/core/crypto/fieldEncryption` subpath provides `createFieldEncryptionKeyring` and owner-local email codecs. The primitive takes 1–32 retained AES-256 keys as 32-byte Uint8Arrays, an active key ID and the distinct lookup key. It copies key bytes at construction and returns an immutable API. IDs and purposes contain 1–64 ASCII letters, digits, underscores or hyphens. Never reuse an ID for different material. Environment changes after construction do not change a running owner's keys.

Writes use `enc:v2:<key-id>:<base64 payload>`, a random 96-bit nonce and a full 128-bit AES-256-GCM tag. Associated data remains `strata:field:v2:<key-id>:<purpose>`; existing secure v2 envelopes remain readable without rewriting. Email uses purpose `email`; MFA uses `mfa`. Key ID, purpose, IV, ciphertext and tag are authenticated. Reads select only the identified retained key; there is no key guessing. Unknown versions, missing keys, noncanonical/truncated payloads and authentication failures reject with sanitized errors.

Email lookup normalizes with trim/lowercase and uses HMAC-SHA256 with the separate lookup key. The primitive `lookup(value)` expects already normalized input. Changing the active encryption key does not change lookup hashes, account lookup or uniqueness. **Pin lookupKey across encryption-key rotations.** Do not toggle the email feature flag while rotating encrypted indexes. Email ciphertext remains readable when new email encryption is disabled; successful reads never rewrite records.

## Encryption-key rotation

Generate a new encryption key under a new ID, retain all keys needed for existing records/backups, and deploy that retained map to every HTTP process, worker and command before making the new ID active. Keep lookupKey unchanged. Compatible readers can read both generations without an upgrade window or automatic record rewriting. Rollback must retain every key ID already written. Retiring a key requires an inventory of live records, soft-deleted records, backups and exports; changing configuration alone cannot prove it is safe.

## Explicit maintenance tooling

The existing `@getstrata/core/crypto/fieldEncryptionRotation` subpath exports `createFieldEncryptionRotationMigration(name, driver, { rls? })` and `runFieldEncryptionRotationBatch(options)`. Register its checkpoint migration explicitly. Auth boot does not create tables or rewrite records. This is maintenance-only tooling, not online re-encryption.

Stop admission and drain all writers before invoking it. `maintenanceMode: true` asserts that writers have stopped; it provides no authorization or distributed admission control. Use an authorized administrative database session. For RLS, install the framework tenancy helpers first, create the checkpoint migration with `rls: true`, and run one batch in the owned session's explicit tenant scope. The helper does not enumerate tenants or enable bypass.

Pass a bound repository, unique runId, stable scopeId, explicit field descriptors with purpose and optional lookupColumn, source/target keyrings, and batchSize (1–500). For ordinary encryption-key rotation, both keyrings use the same lookup key. A deliberate lookup-key replacement requires stopped writers, an explicit maintenance migration of every affected index and coordinated configuration promotion. It must never happen as a side effect of changing activeKeyId.

Only nonnegative safe integer primary keys are supported. Each batch projects declared fields, includes soft-deleted records, preserves NULLs and unrelated columns, checks original/stored values, and commits updates with its durable cursor. Failed records are not skipped. Decryption, storage, uniqueness, concurrency or cancellation failures roll back the batch; resume from the persisted checkpoint. A lost commit acknowledgement can be uncertain, so inspect/resume the checkpoint rather than assuming rollback. AbortSignal is cooperative between SQL operations; configure database/network timeouts too. Errors do not include row IDs, SQL, ciphertext or secrets.

While writers remain stopped, use a fresh runId with `mode: 'audit'` and source equal to target to verify every declared table, tenant and field is readable/queryable without historical live keys. Completed checkpoints describe only their frozen run, not future writes or backups. Verify account lookup, uniqueness and MFA under the promoted runtime configuration before resuming traffic. Keep historical backup keys until their dependent copies expire or are explicitly migrated; test restores in isolation. Never attach a backup to incompatible live lookup configuration.
