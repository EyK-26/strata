# Audit

The `audit_log` table records who did what. Write an event in the transaction that makes the change.

```ts
// src/commands/AuditDemo.ts
import type { NamedCommand } from '@getstrata/framework/application';
import { DB } from '@getstrata/framework/database';
import { writeAuditEvent } from '@getstrata/framework/logging';

import { Product } from '../models/Product.ts';

export default {
	name: 'audit:demo',
	description: 'Create a product and record it',
	async run({ withDatabase }) {
		await withDatabase(async () => {
			await DB.transaction(async (tx) => {
				const product = await Product.create({ name: 'Lamp', price: '5.00' });
				await writeAuditEvent(tx, {
					action: 'product.created',
					subjectType: 'product',
					subjectId: product.get('id'),
					payload: { name: product.get('name') },
				});
			});
		});
	},
} satisfies NamedCommand;
```

It returns the row's id. In a request, the user, workspace, IP address and trace id are filled in. In a job or command, pass what you have as a third argument, `{ userId, workspaceId, traceId, ipAddress, userAgent }`. Take these from your own context, never from a request body or an unverified job payload. With [workspaces](workspaces.md), `workspaceId` must match the current workspace.

## Rules

| Rule     | Value                                                                                                                       |
| -------- | --------------------------------------------------------------------------------------------------------------------------- |
| Payload  | Plain JSON, at most 65,536 bytes, 20 levels and 10,000 values.                                                              |
| Redacted | Keys for passwords, secrets, tokens, cookies, credentials and private keys. A secret under another name is stored as it is. |
| Text     | `action` and `subjectType` are required, at most 255 characters, no control characters.                                     |
| Ids      | Positive integers, or `null`.                                                                                               |

The application can add and read rows. It cannot delete them or change what they say. A checksum is stored with each row; it is not a signature. `migrate:rollback` will not drop a table with rows in it.

## Send events to a SIEM

Set these and run the [schedule](schedule.md): the task `audit-export` runs every minute.

| Setting                       | Meaning                                                    |
| ----------------------------- | ---------------------------------------------------------- |
| `FEATURE_SIEM_EXPORT=true`    | Turn it on.                                                |
| `SIEM_EXPORT_URL`             | Where to `POST`. HTTPS and a public address in production. |
| `SIEM_EXPORT_TOKEN`           | Sent as a bearer token.                                    |
| `SIEM_EXPORT_FORMAT`          | `json` (default) or `cef`.                                 |
| `SIEM_EXPORT_BATCH_SIZE`      | Events per request, 100 (1 to 10,000).                     |
| `SIEM_EXPORT_MAX_EVENTS`      | Per run, 1000 (1 to 100,000).                              |
| `SIEM_EXPORT_MAX_DURATION_MS` | Per run, 10000 (1 to 60,000).                              |

A row is marked sent after your endpoint answers with success. It can arrive twice: drop duplicates by `event_id` (`externalId` in CEF). Actor and subject ids beyond JavaScript's safe integers arrive as strings. With workspaces, the export needs grants on the operations login, see [database roles](database-roles.md).

## What goes wrong

| Message                                                     | Fix                                                                      |
| ----------------------------------------------------------- | ------------------------------------------------------------------------ |
| `Audit identifiers must be positive safe integers or null.` | Check `subjectId` and `userId`.                                          |
| `Audit metadata contains invalid text.`                     | Shorten or clean `action` or `subjectType`.                              |
| `Scheduled tasks failed: audit-export.` from `schedule:run` | Rows stay and are sent later. `--verbose` shows the cause.               |
| `SIEM export failed with status 500.`                       | Check your endpoint and token.                                           |
| Nothing is sent                                             | No `SIEM_EXPORT_URL`, the flag is off, or `schedule:run` is not running. |
