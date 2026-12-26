# Scheduled occurrences and ownership

`schedule.command(expression, name, handler)` registers a five-field cron expression (minute, hour, day of month, month, day of week), checked against Bun's cron parser at registration. Fields take numbers, `*`, ranges, lists, steps and month or weekday names (three letters or full), and `@yearly`, `@monthly`, `@weekly`, `@daily`, `@hourly` and their aliases. When both day fields are restricted, either one matching is enough. A task is due in a minute when its expression matches that minute on the wall clock of the process time zone (see [Daylight saving time](#daylight-saving-time)). Names are trimmed, nonempty, unique within a schedule and at most 200 characters; a schedule supports at most 4,096 tasks. Keep names stable across deployments. Changing the expression does not change a task's ownership identity; changing its name or coordination namespace does. All replicas must share schedule definitions, namespace, cron timezone and synchronized clocks.

A task claimed, completed or failed by another runner for that minute, or blocked by overlap, is skipped. A handler exception or coordination failure fails the run; it does not silently fall back to local execution. An idle schedule acquires no leases and opens no job scopes.

The application registers `audit-export` every minute only when `FEATURE_SIEM_EXPORT=true` at schedule creation. Credential pruning runs independently every 15 minutes when configured. There is no default heartbeat.

The runner continues with later due tasks after an individual task fails. At the end the run fails with an error that names the failed tasks, for example `Scheduled tasks failed: export, prune.` In-process cron logs these names separately from redacted error details. Use stable task names free of sensitive data.

## Application tasks

Use the calendar helpers wherever a cron string is accepted. These compile to ordinary
five-field expressions at registration and use the same lease and daylight saving rules.

```ts
import { every } from '@getstrata/framework/schedule';

schedule.task(every.weekdayAt('09:15'), 'digest', sendDigest);
schedule.forEachTenant(every.minutes(15), 'orders.expire', expireOrders);
```

Minute steps must divide 60 evenly and be shorter than an hour. Use `every.hourAt(0)`
for hourly work. `every.dayAt('18:30')`, `every.weekOn(1, '08:00')` (0 is Sunday),
and `every.monthOn(1, '08:00')` use local 24-hour time. A day absent in a month is skipped.

Run `bun strata schedule:list` to see the registered expressions and next nominal runs without claiming any leases. Run `bun strata schedule:run` once per minute from the application directory, including in development when you want scheduled maintenance. The HTTP process does not start a scheduler.

The default export of `src/schedule.ts` takes the schedule and the application services, and registers your tasks: `export default (schedule: ApplicationSchedule, services: ModuleServices) => { … }`. A module's `schedule` has the same shape. The framework's own tasks (audit export, pruning of expired account credentials) need no file. Use `schedule.task` for application-wide work with the runtime database. RLS applications can use the dedicated operations connection to page through active workspaces. Each callback runs separately with the runtime role, a tenant transaction and a tenant-local cache scope.

```ts
schedule.forEachTenant(
	'0 * * * *',
	'orders.expire',
	async ({ database, tenant, signal, occurrenceId }) => {
		await expireOrders(database, tenant.id, signal, occurrenceId);
	},
	{ catchUpMinutes: 5 },
);
```

Design the work to be idempotent by workspace and occurrence. A failure stops iteration. Earlier workspaces may already have committed. Ownership is checked before each workspace and before its transaction commits. For external effects, use a durable outbox. Logs identify the failure stage and transport codes without recording arbitrary task messages.

With Redis, the optional fourth argument on `task`, `forEachTenant` or `command` can include `catchUpMinutes` from 0 to 60. Each tick also checks those preceding minutes against the same occurrence records, oldest first for each task. This includes minutes before first deployment. Retain completion records longer than the entire window.

## Redis coordination

`schedule:run` and the in-process cron read the settings from the environment they are given: `SCHEDULER_COORDINATION` (Redis in production, one runner elsewhere), `REDIS_URL`, and the namespace `<APP_KEY_PREFIX>:schedule`. `schedule:run` requires `REDIS_URL` when there is due work; the in-process cron requires it when it is built. Namespaces are trimmed, nonempty and at most 512 characters.

When a Redis command fails or times out, the scheduler discards the affected connection and opens a fresh one for the next command, including within the same minute. It never retries the uncertain command. A timed-out claim may still be active in Redis, so the handler stays skipped for that attempt.

Each task has an active overlap lease, a minute occurrence lease, and a record for that occurrence: completed or failed. Lua atomically claims both leases only if neither is owned and the occurrence has no record. Random ownership tokens guard renewal, completion and release. All keys for a task share a Redis Cluster hash slot. Keys have TTLs; no KEYS/SCAN operations or permanent completion history are used. Wrong key types fail before script mutation.

Leases last 30 seconds and are renewed every 10, a command times out after one second, and records of completed and failed occurrences are kept for seven days. Deduplication ends when the record's TTL expires. Use durable application idempotency for longer-lived effects.

Run multiple schedulers against the same Redis coordination store and namespace. A task holding its overlap lease excludes later minute occurrences until it completes, fails or loses ownership. Skipped overlapping minutes are not queued. By default the scheduler skips missed minutes after a restart. A handler failure records the occurrence as failed and frees the overlap lease: no runner starts that occurrence again, however late it reaches the task, and the next minute runs as usual. An occurrence whose runner died, or whose lease expired, has no record and can be claimed again, within a task's `catchUpMinutes`. The ordinary next tick evaluates the new current minute.

## Handler contract and replay

```ts
schedule.command('* * * * *', 'inventory-scan', async (context) => {
	// Stable opaque ID: namespace + task name + scheduled minute.
	const key = context.occurrenceId;
	await context.assertOwnership();
	await applicationScan({ idempotencyKey: key, signal: context.signal });
});
```

Context includes `taskName`, `occurrenceId`, the minute-normalized `scheduledAt`, an `AbortSignal` and `assertOwnership()`. IDs differ across tasks/namespaces and stay the same when replaying an occurrence. `assertOwnership` waits for any renewal in flight, then performs an ownership-checked renewal and rejects on loss or uncertainty. Failed renewal, or no renewal confirmed within `leaseMs` of being sent, aborts the signal; handlers must stop cooperatively and await all their work. Completion is rejected after ownership loss. Redis command deadlines do not prove whether an unacknowledged mutation happened; lease expiry/completion lookup and replay remain authoritative.

Normal lifecycle stop ends admission; it does not cancel an already admitted handler's signal. Renewal continues while that work drains. Only lease loss/uncertainty aborts that signal. The lifecycle hard deadline remains the final process bound; process death leaves expiring leases, not completed records.

A lease is not a database fencing token and cannot stop a paused process or uncooperative handler from making external writes. Redis failover, eviction or lost completion persistence can also permit replay. Use a coordination Redis with appropriate durability, capacity and eviction policy, and verify failover for your deployment. Protect effects with application database constraints, transactions and provider idempotency keys. Delivery can repeat; this does not provide exactly-once effects or a guaranteed catch-up schedule.

## Daylight saving time

The scheduler reads the wall clock of the process time zone (`TZ`), like Bun's cron. Containers default to UTC, which has no daylight saving time; prefer UTC for schedulers. In a zone with daylight saving time:

- A fixed-time task, whose minute and hour fields do not start with `*` (such as `30 2 * * *` or `@daily`), runs once a day on transition days. If the clock skips its time, it runs at the first minute after the jump (02:30 runs at 03:00 when 02:00 becomes 03:00). If the clock repeats its time, it runs only the first time.
- An interval task, whose minute or hour field starts with `*` (such as `30 * * * *`, `*/15 * * * *` or `@hourly`), follows real time: it does not catch up on skipped minutes, and runs in both passes of a repeated hour.

All replicas must use the same time zone.

## schedule:run output

`schedule:run` prints `Running scheduled task: <name>` for each task it claims, just before it runs, and `No scheduled tasks due.` when none is due. When tasks are due but all ran, failed or are running elsewhere, it prints `No scheduled task started here: each due task already ran or is running elsewhere.` A failed run exits non-zero with a message that names the failed tasks.

## Explicit single-runner mode

`SCHEDULER_COORDINATION=single-runner` selects one-process operation; the commands default to it outside production. The process retains an active lease, a high-water mark of attempted minutes and the last failed minute per registered task, bounded by the task limit. It suppresses same/older minutes and overlap in that process, but state is lost on restart. Separate processes do not coordinate. Configure this explicitly in production only when the deployment truly has one scheduler process. It is never a Redis outage fallback.

`schedule:run` and the in-process cron use the same coordination policy and drain before closing. Configure coordination before launching them; workers and HTTP replicas do not select independent scheduler namespaces.

References: [Redis distributed lease ownership](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/), [Bun cron](https://bun.com/docs/runtime/cron).
