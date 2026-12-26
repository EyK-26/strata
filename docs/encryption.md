# Encryption

Keys live in `KMS_ENCRYPTION_KEYRING`. Strata uses them for MFA secrets, for user email addresses if you turn that on, and for your own fields.

```sh
openssl rand -hex 32   # run it once for each key
```

```sh
KMS_ENCRYPTION_KEYRING='{"version":2,"activeKeyId":"2027","encryptionKeys":{"2027":"<key>"},"lookupKey":"<other key>"}'
```

In a file for `docker --env-file`, write the value without quotes.

Keep the keys in your secret store, not in the repository. `lookupKey` must differ from every encryption key, and **must never change**. Losing a key makes its data unreadable, so back the keyring up. A generated app has its own local keys in `.env`.

## Encrypt your own field

```ts
// src/commands/PassportDemo.ts
import type { NamedCommand } from '@getstrata/framework/application';
import { resolveFieldEncryptionKeyring } from '@getstrata/framework/migrations';
import { ENVIRONMENT_TOKEN } from '@getstrata/framework/services';

export default {
	name: 'passport:demo',
	description: 'Encrypt and read back a value',
	async run({ services }) {
		const keys = resolveFieldEncryptionKeyring(services.resolve(ENVIRONMENT_TOKEN));
		if (!keys) throw new Error('Set KMS_ENCRYPTION_KEYRING.');
		const stored = keys.keyring.encrypt('AB123456', 'passport');
		console.log(keys.keyring.decrypt(stored, 'passport'));
		console.log(keys.keyring.lookup('ab123456'));
	},
} satisfies NamedCommand;
```

`encrypt` returns `enc:v2:<key id>:...`; store it in a text column. The second argument is the purpose: you must use the same one to decrypt. To search by equality, store `lookup(value)` in a second column. It is a keyed hash of exactly what you pass, so trim and lower-case first.

## Encrypt email addresses

| `FEATURE_FIELD_ENCRYPTION`        | `users.email` | `users.email_lookup` |
| --------------------------------- | ------------- | -------------------- |
| `false`, or unset with no keyring | address       | address              |
| `true`, or unset with a keyring   | encrypted     | keyed hash           |

A generated app sets `false`. MFA secrets are always encrypted, whatever this says.

To turn it on:

1. Give every process the keyring, then stop the server, workers and commands.
2. Set `FEATURE_FIELD_ENCRYPTION=true` and run `bun strata encryption:rotate`. It encrypts every address and checks the result.
3. Start again.

Pending workspace invitations stop working: invite again. Turning it off later is not supported; restore a backup made before step 2 instead.

Registration, sign-in and the other account routes handle the encryption. In a command or seeder, create users with `accounts.create`. Your own writes to `users` must not put a plain address in `email`.

Find an account with `User.findByEmail(email)`. With encryption on, a filter on `email` or
`users.email` of the account model is refused, also through a relation, `whereHas`, or an `exists` or
`unique` rule. A join from another model and your own SQL are not refused: they compare ciphertext
and find nothing.

## Rotate keys

1. Add the new key to `encryptionKeys`, keep the old ones, and deploy to every process. `activeKeyId` stays.
2. Set `activeKeyId` to the new key and deploy.
3. Run `bun strata encryption:rotate`. It rewrites account data. After a failure, run it again.
4. Keep the old key for at least 7 days: pending invitations are not rewritten. Keep it as long as any backup needs it.

`encryption:rotate` does account fields only. Rewrite your own columns with a command, while nothing else writes them. It records progress in `strata_encryption_rotation`, which an app with accounts has. Without it, add a migration that exports `createFieldEncryptionRotationMigration("<name>")` from `@getstrata/framework/migrations`.

```ts
// src/commands/RotateContacts.ts
import type { NamedCommand } from '@getstrata/framework/application';
import { defineTable } from '@getstrata/framework/database';
import {
	resolveFieldEncryptionKeyring,
	runFieldEncryptionRotationBatch,
} from '@getstrata/framework/migrations';
import { ENVIRONMENT_TOKEN } from '@getstrata/framework/services';

type Contact = { id: number; phone: string };
const contacts = defineTable<Contact, 'id'>({
	name: 'contacts',
	primaryKey: 'id',
	columns: ['id', 'phone'],
});

export default {
	name: 'contacts:rotate',
	description: 'Re-encrypt contacts',
	async run({ app, services }) {
		const keys = resolveFieldEncryptionKeyring(services.resolve(ENVIRONMENT_TOKEN));
		if (!keys) throw new Error('Set KMS_ENCRYPTION_KEYRING.');
		const invoke = app.operations ?? app.invoke;
		const run = Date.now().toString(36);
		for (const mode of ['rotate', 'audit'] as const) {
			for (let done = false; !done;) {
				const batch = await invoke(
					{ kind: 'command', actor: { kind: 'system', policy: 'cli.contacts' } },
					({ database }) =>
						runFieldEncryptionRotationBatch({
							session: database,
							tenantId: null,
							table: contacts,
							runId: `contacts-${mode}-${run}`,
							scopeId: 'contacts',
							maintenanceMode: true,
							source: keys.keyring,
							target: keys.keyring,
							fields: [{ column: 'phone', purpose: 'phone' }],
							mode,
							batchSize: 100,
						}),
				);
				done = batch.completed;
			}
		}
	},
} satisfies NamedCommand;
```

A field may also have a `lookupColumn`, and `plaintext: "encrypt"` to encrypt values that are still plain. Batches take 1 to 500 rows. With workspaces, the operations login needs rights on your table and on `strata_encryption_rotation`, see [database roles](database-roles.md).

## What goes wrong

| Message                                                            | Fix                                                              |
| ------------------------------------------------------------------ | ---------------------------------------------------------------- |
| `Unable to decrypt encrypted field.`                               | The key id is missing from the keyring, or the purpose differs.  |
| `Account encryption rotation batch failed.`                        | Run with `--verbose`, fix the cause, run again.                  |
| `Encryption rotation batch failed; ... Reason: Unencrypted field.` | A value is still plain: add `plaintext: "encrypt"` to the field. |
| Sign-in fails after turning encryption on                          | Rows were not rewritten: run `encryption:rotate`.                |
| Production asks for a keyring                                      | MFA or encryption is on, or you use outbound webhooks.           |
