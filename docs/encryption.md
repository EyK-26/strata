# Encryption

Declare a column encrypted and use the model as before: it is stored as ciphertext and reads back as the value you wrote.

## Declare

```ts
// src/models/Guest.ts
import { defineModel, encrypted, field } from '@getstrata/framework/model';

export class Guest extends defineModel({
	table: 'guests',
	fields: {
		id: field.number(),
		name: field.string(),
		passport: encrypted({ lookup: 'passport_lookup' }),
		note: encrypted().nullable(),
	},
}) {
	static $fillable = ['name', 'passport', 'note'] as const;
}
```

The migration makes `passport` and `note` `text` columns and `passport_lookup` a `string` of 64, unique or indexed as you need. `bun strata make:model Guest --fields=name:string,passport:encrypted:unique,note:encrypted?` writes both.

`get`, `toJSON`, relations, observers and notifications give the plain value. `lookup` names a column that holds a keyed hash, which you neither declare nor fill. With it, `where({ passport })`, `whereIn`, and `unique` and `exists` rules work; the value must match exactly, so trim and lower-case before you write if that should not matter.

To encrypt account email addresses, the same way, set `encryptEmail: true` in `src/config/auth.ts`. It is off unless you do, in every environment. `User.findByEmail(email)` and `where({ email })` then use `users.email_lookup`, and addresses are trimmed and lower-cased.

## Keys

```sh
openssl rand -hex 32   # run it once for each key
```

```sh
KMS_ENCRYPTION_KEYRING='{"version":2,"activeKeyId":"2027","encryptionKeys":{"2027":"<key>"},"lookupKey":"<other key>"}'
```

In a file for `docker --env-file`, write the value without quotes. A generated app has its own local keys in `.env`. MFA secrets are encrypted with the same keyring.

Keep the keys in your secret store, not in the repository. `lookupKey` must differ from every encryption key, and **must never change**. Losing a key makes its data unreadable, so back the keyring up.

## Rotate

`bun strata encryption:rotate` finds every encrypted column of your models, the account email, the MFA secrets and the signing secrets of outbound webhooks. It writes them under the active key, encrypts column values that are still plain, fills empty lookup columns (so you can add `lookup` to a column that is already encrypted), and checks the result. It can run while the server does: it locks rows a batch at a time. A value it cannot rewrite is reported by table, column and row id, the rest are still rotated, and it exits with an error. Fix what it names and run it again.

To encrypt a column that already holds data, or to turn `encryptEmail` on with accounts in the database: stop the server, workers and commands, deploy the change (with the lookup column), run the command, and start again. A server does not start while `encryptEmail` and the stored addresses disagree. Pending workspace invitations stop working: invite again.

To change keys:

1. Add the new key to `encryptionKeys`, keep the old ones, and deploy to every process. `activeKeyId` stays.
2. Set `activeKeyId` to the new key, deploy to every process, and wait until the old ones have stopped.
3. Run `bun strata encryption:rotate`.
4. Keep the old key for at least 7 days after step 2: pending invitations are not rewritten. Keep it as long as any backup needs it. Run `encryption:rotate` once more right before you remove it.

With workspaces, the operations login needs rights on every table it rewrites, see [database roles](database-roles.md).

## What cannot be done

- **Search and order.** Only equality, through `lookup`. `like`, ranges, `orderBy`, `groupBy`, aggregates, joins and full-text search on an encrypted column are refused.
- **Tie a value to its row or workspace.** A value is bound to `table.column` only, and equal values have equal hashes, across workspaces too.
- **SCIM's `user_name`** is stored in plain text, even when it is an email address.
- **SQL of your own** reads and writes ciphertext. Go through the model, or `db.table(modelTable(Guest))`.
- **Rename** a table or column and keep its values: each value is bound to `table.column`.
- **Cache or publish a model.** The cache and the outbox refuse a model that has encrypted columns. What you take out of it, with `get` or `toJSON`, is plain: a route with `cache`, a stored idempotent response, a log line or an audit payload keeps whatever you put there.
- **Turn `encryptEmail` off** once addresses are encrypted. Restore a backup made before you turned it on.

## What goes wrong

| Message                                                    | Fix                                                             |
| ---------------------------------------------------------- | --------------------------------------------------------------- |
| `... is encrypted: set KMS_ENCRYPTION_KEYRING.`            | Give this process the keyring.                                  |
| `... of row 7 is not encrypted.`                           | Run `encryption:rotate`.                                        |
| `Cannot decrypt ... of row 7`                              | The key id is missing from the keyring, or the value was moved. |
| `encryptEmail is on, but users.email holds ... plaintext.` | Run `encryption:rotate`.                                        |
| `users.email holds encrypted addresses, but ... is off.`   | Set `encryptEmail: true` again.                                 |
| `users.email cannot be decrypted`                          | Put the removed key back in the keyring, then rotate.           |
| `users.email_lookup does not match its address`            | Restore the `lookupKey` that wrote it.                          |
| `Cannot read accounts at start`                            | Give the role the `SELECT` the message names.                   |
| `Encryption rotation failed for:`                          | Fix each row or column it lists, run again.                     |
| Production asks for a keyring                              | MFA or an encrypted column is on, or you use outbound webhooks. |
