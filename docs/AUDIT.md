# Audit events and SIEM delivery

New starter applications include PostgreSQL `audit_log` storage, its pending-export
index, and tenant RLS when selected. The log is append-only for the runtime role:
migration provisioning grants it `SELECT` and `INSERT` on `audit_log` and the
sequence access inserts need, never `DELETE` or an `UPDATE` of recorded columns.
Without tenant RLS the runtime role may also update `exported_at` alone, because
the exporter acknowledges delivery on that connection; with RLS the exporter runs
on the operations connection, which keeps its separate DML grants. The grant step
reapplies this after every migration. HTTP continues to use the restricted runtime
connection.
Existing applications can add an explicit migration without editing applied history:

```ts
import { createAuditLogMigration } from '@getstrata/core/audit/exportAuditLogs';

export default createAuditLogMigration('0008_audit_log', { rls: true });
```

Use `rls: false` for an application without tenant RLS. Run this through the normal
migration command with migration credentials so its role-grant step follows the
schema changes. Production operators must ensure externally managed roles and
default privileges cover this table and its sequence. Ordinary rollback refuses to remove a populated audit table;
an explicit development fresh reset follows the normal destructive-reset policy.
Audit row, actor and subject columns use 64-bit PostgreSQL identifiers. The writer
accepts actor and subject identifiers only as positive safe integers, and the exporter
sends them as JSON numbers. A row written outside the framework writer can hold a value
above `Number.MAX_SAFE_INTEGER`; the exporter sends that identifier as its exact decimal
string (for example `"9007199254740993"`) instead of stopping the export, so SIEM
consumers must accept a number or a string for `actor_user_id` and `subject_id`. The
exported event ID is a string.

## Identifier width upgrade

The starter migration `0010_widen_audit_identifiers` (and the repository fixture's
`0043_widen_audit_identifiers`) changes `audit_log.id`, `user_id` and `subject_id` from
`INTEGER` to `BIGINT`. PostgreSQL rewrites the table and rebuilds its indexes for this,
holding an `ACCESS EXCLUSIVE` lock on `audit_log` until the migration commits. While it
runs, every transaction that writes or reads an audit event waits, including the domain
writes that record audit events and the exporter. The time grows with the table size.

- Run it in a maintenance window or a period of low write traffic, with the workers
  that export audit events stopped.
- Export and prune old audit rows first if the table is large, and time the migration
  on a copy of production data.
- Set a `lock_timeout` for the migration role (for example
  `ALTER ROLE <migration role> SET lock_timeout = '5s'`) so the migration fails
  instead of queueing all writes behind a long-running transaction; then retry.

A new application applies it to an empty table, which takes no noticeable time.
Rolling it back narrows the columns again and fails once a value exceeds `INTEGER`.

## Write an event

The writer accepts a selected database or transaction, an event, and optional
trusted context. It opens no connection or transaction and never commits, retries
or changes tenant policy. Include it in the transaction containing the domain write:

```ts
import { writeAuditEvent } from '@getstrata/core/audit/exportAuditLogs';

return ports.database.transaction(async (transaction) => {
	const task = await transaction.model(Task).create({ title });

	await writeAuditEvent(
		transaction,
		{
			action: 'task.created',
			subjectType: 'task',
			subjectId: task.get('id'),
			payload: { title: task.get('title') },
		},
		{
			tenantId: ports.established.tenant.id,
			signal: request.signal,
		},
	);

	return task.toObject();
});
```

The returned number is the audit row ID. Actor, tenant, request metadata and trace
default to the current framework contexts. Jobs and commands can supply
`userId`, `tenantId`, `traceId`, `ipAddress` and `userAgent` from their established
execution. Never copy these context fields from an HTTP body or unverified queue
payload. IDs use positive safe integers; system events can use null actor/tenant
IDs. Tenant RLS denies missing or mismatched tenant IDs on the runtime role.
Global maintenance events require the separately validated operations capability.

Only include useful domain fields. Password, secret, token, authorization, cookie,
credential and private-key fields are redacted recursively before storage and
again before export, including legacy rows. Redaction does not recognize sensitive
values hidden under unrelated field names. Payloads must be plain JSON records,
with dense arrays, at most 20 object levels and 10,000 values. The writer limits
current and previous payloads together to 65,536 UTF-8 bytes. Text metadata is
bounded to 255 characters and rejects control characters. A checksum records the
redacted event content; it is not an immutable ledger or a signature.

Cancellation is checked before and after the insert. Use a transaction when a
cancelled operation must roll back its event and business write together.
Autocommit writes can already be durable when cancellation or transport loss is
reported; do not replay them automatically.

## Export accepted batches

The application-owned `auditExport(signal?)` capability and `audit.export` job
pass cancellation through to SQL acquisition and outbound HTTP. Scheduled export
runs only when `FEATURE_SIEM_EXPORT=true`. Configure a public SIEM endpoint and
optional bearer credential in the owning application's environment:

| Variable                      | Default | Accepted range                   |
| ----------------------------- | ------- | -------------------------------- |
| `SIEM_EXPORT_BATCH_SIZE`      | 100     | 1–10,000 events per HTTP request |
| `SIEM_EXPORT_MAX_EVENTS`      | 1,000   | 1–100,000 events per invocation  |
| `SIEM_EXPORT_MAX_DURATION_MS` | 10,000  | 1–60,000 milliseconds            |

Set `SIEM_EXPORT_URL`, optional `SIEM_EXPORT_TOKEN`, and `SIEM_EXPORT_FORMAT=json`
or `cef`. Production endpoints require HTTPS and the normal public-network
outbound URL policy. Environment policy is captured when the exporter is created.

For a custom consumer, construct `createAuditExporter({ environment, runSql })`.
`runSql(work, signal?)` must enter the application's authorized persistence
invocation and await an owned SQL transaction before returning. RLS workers use
the isolated operations invocation to scan tenants. Tenant-scoped callers can
supply their tenant transaction; the exporter preserves that policy and never
commits or releases an outer transaction. Avoid holding caller transactions across
HTTP when separate SQL scopes are possible.

Each batch releases its owned SQL scope before HTTP and acknowledges only that
accepted snapshot in one UPDATE. Failed or cancelled delivery remains pending.
The event/time budgets stop admitting new work; in-flight native SQL must settle
under its owner before cleanup can complete. A short batch ends the invocation
without chasing concurrent low-volume arrivals.

Delivery is at least once. An accepted HTTP request followed by a failed,
cancelled or rolled-back acknowledgement can be delivered again, as can concurrent
exporters selecting the same pending rows. JSON includes stable string `event_id`; CEF
includes `externalId`. Deduplicate using the application event type and event ID.
`event_id` is the exact decimal row ID, not a count of delivery attempts.
