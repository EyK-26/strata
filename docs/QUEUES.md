# Queues and recovery

Choose `QUEUE_DRIVER=sync` for inline work during development and tests. Use `QUEUE_DRIVER=redis` and `REDIS_URL` for durable background jobs. Generated providers and CLI commands use `createProductionQueue` and `createQueueWorker` with Redis Streams.

Create an application-owned `JobRegistry`, pass it to `registerDefaultJobs(registry)` and `await discoverJobs(registry, options)`, and supply it as the registry option to `createProductionQueue(driver, { redisUrl, failedJobs, registry })`. `RedisStreamsQueue(redisUrl, registry)` also requires this explicit registry. `createQueueWorker(redisUrl, failedJobs, registry, options)` receives the registry as its third argument; use matching registrations for producers and workers.

Type injected workers with `ReturnType<typeof createQueueWorker>`. Jobs can implement `handle(payload)` or accept a second argument for the execution context.

For custom queue wiring, `createSystemQueueServices(invoke, options)` takes
`jobContext`, `handoff`, a `systemJobs` allowlist, and `resolveTenant(id)`.
`createQueueServices` takes the same tenant resolver option.
Applications composed via `defineApp` get this wiring at boot, from the
definition's `queueIdentity` and `resolveTenant` (which receives the selected
database and tenant ID). With RLS, the boot uses an operations invocation
separate from the request invocation for privileged tenant lookup, recovery and
audit export; without RLS, it uses none, and a boot that sets
`OPERATIONS_DATABASE_URL` without RLS is refused with a `TypeError`. Audit
exports are cancelled with the job and, with a handoff, unsigned work is
admitted only for the framework's own jobs (`SYSTEM_JOB_NAMES`) plus
`queueIdentity.systemJobs`.

## Dispatch and transactions

Application queues snapshot the job payload and signed identity at dispatch. A payload is a plain object of JSON values: strings, finite numbers, booleans, null, plain objects and arrays. Every driver refuses anything else at dispatch with a `TypeError` that starts `Queue job payload`, rather than letting JSON serialisation change it or the worker quarantine it: an array or other non-object payload, `Map`, `Set`, `Date`, class instances, functions, `undefined` values, `BigInt`, `NaN`, `Infinity`, symbols, accessors, `toJSON` methods and cycles. Convert such values first, for example a `Date` to its ISO string.

With `QUEUE_DRIVER=redis`, each Redis call of a dispatch, `enqueue` or `cancel` must finish within `QUEUE_COMMAND_TIMEOUT_MS` (default 5000, the cache's command timeout). Otherwise the call rejects with code `ERR_QUEUE_REDIS_DEADLINE` and the connection is replaced, so a Redis outage fails callers quickly instead of holding requests open. The job may still have been enqueued if Redis applied the write before the deadline passed; dispatch again only if the job is idempotent. In an owned database transaction, `await queue.dispatch(job, payload)` registers publication for after commit. This applies to sync and Redis, including RLS requests. A released savepoint passes its registrations to the parent. Rolling back a savepoint or the outer transaction discards the corresponding work. Outside a transaction dispatch starts immediately.

Use `await queue.dispatch(job, payload, { immediate: true })` only when publication should survive rollback. Low-level transport constructors, direct Streams `enqueue` and administrative replay also publish immediately.

Always await dispatch inside the transaction. A detached task that tries to defer work after its transaction or savepoint has finished receives a `PersistenceError` with code `DATABASE_TRANSACTION_FINISHED`. The queue does not publish that job.

After a confirmed commit and connection release, the framework attempts each callback in registration order even if an earlier callback failed or the client disconnected. Callbacks and their nested work share `POST_COMMIT_TIMEOUT_MS` from the start of this phase, with a default of 30 seconds. This cooperative deadline is independent of the caller’s deadline and abort signal. Shutdown stops admitting callbacks for ordinary commands and jobs. Requests and executions configured to drain can continue until the shutdown deadline.

A failure reports `DATABASE_POST_COMMIT_FAILED` with `data: 'committed'`. Do not retry the business write. Inspect `error.failedObservers` for the one-based position and original cause of each failed callback in the final committed list. Registrations discarded by a savepoint rollback do not count. A batch uses its first position. A single failure retains its original `error.cause`. Multiple failures produce an `AggregateError` cause in the same order. Keep these causes private. HTTP logs include the failure count, up to 16 positions and recognized transport codes.

A transport error can leave delivery uncertain. A process crash between commit and publication can lose work. For durable delivery, write a transactional outbox event alongside the business change and make its listener idempotent.

For tenant jobs use [scoped database access](TENANCY.md#background-jobs). Use `runWorkspaceAction` to recheck workspace authority at execution.
Signed tenant handoffs carry a tenant reference with `id`; workers resolve the
full tenant for each attempt. A failed lookup reports `QUEUE_JOB_TENANT_UNRESOLVED`.
Import `QueueJobTenantError` from `@getstrata/core` or
`@getstrata/core/queue/jobTenantError` and inspect its `permanent` flag to
distinguish an unusable tenant from a resolver failure subject to retry.

## Job middleware

A job class or `defineJob` can declare an ordered list of middleware from `@getstrata/core/queue/job`.
For example, construct these gates using your application cache and throttle store.

```ts
const middleware = [
	withoutOverlapping(cache, ({ payload }) => `invoice:${payload.invoiceId}`, 30_000),
	rateLimited(throttle, 'billing', { key: 'exports', maxAttempts: 20, decaySeconds: 60 }),
];
```

The runner scopes keys to the resolved tenant. Use shared Redis stores for coordination across workers.
Each middleware must await `next()` exactly once. An overlapping attempt, a refused quota or an
unavailable store fails the attempt and uses ordinary backoff and retry limits. Configure those
limits for your quota window. Observe `context.signal` in the handler for cancellation and lease
loss. Always make external effects idempotent, including when a process stalls past its lease.

## Worker concurrency

Set `QUEUE_CONCURRENCY` to an integer from 1 to 256. Each process runs one job at a time by default. A single poller reserves work in priority order, and each active slot has its own consumer identity. Allow database capacity for each concurrent handler. Increasing concurrency means jobs can finish in a different order from their admission order.

## Streams delivery contract

Strata requires Redis 8.12 or newer. The minimum is policy, the latest stable release, and every later release is accepted; the commands Strata depends on, such as [`EVAL_RO`](https://redis.io/docs/latest/commands/eval_ro/) for cache reads and [`XAUTOCLAIM`](https://redis.io/docs/latest/commands/xautoclaim/) for Streams, are part of it. Boot refuses an older server named by `REDIS_URL`; when the version cannot be read at boot, it logs a warning and continues. Each existing priority namespace gets a `:stream` key and the framework's `strata-workers-v1` group. Producers use `XADD`. An idle worker promotes due retries, reclaims one pending entry, and reads one new entry for every priority inside a single script, still in high/default/low order. High priority can starve lower priority; bound high-priority traffic accordingly. Group creation starts at `0`, preserving entries produced before workers start.

A bounded `XAUTOCLAIM COUNT 1` scan retains its cursor across polls and recovers idle pending work. `QUEUE_VISIBILITY_MS` defaults to 60000 and must be an integer of at least 30; choose a value comfortably above Redis round-trip latency and expected event-loop stalls. A worker renews at approximately one third of that interval, one renewal at a time; a renewal slower than that is followed at once by the next. If no renewal is confirmed within the visibility interval, measured from when the last confirmed renewal was sent, the worker treats the lease as expired, aborts the handler signal and stops renewing. An atomic owner-and-idle check fences renewal and acknowledgement, so an expired or replaced consumer cannot acknowledge work owned by its successor. Empty consumers are removed after polling, completion, and reclaim to avoid accumulating metadata after worker restarts.

Streams workers renew ownership immediately before recording a terminal failure, including cancellation and deadline expiry. PostgreSQL enforces a unique `failed_job.delivery_key` derived from the stream, entry ID and logical job ID. If ownership changes during the SQL write, both writers converge on the first retained row. Replay creates a new entry, so it can fail independently even with the same logical job ID. This safeguard does not deduplicate handler side effects or survive deletion of the recovery row.

Successful handling or a persisted terminal `failed_job` record permits `XACK` and `XDEL` in the same Lua operation. If SQL cannot record a terminal outcome, the entry stays pending until its fifth delivery. If that delivery also fails to record the outcome, the worker moves it to `:stream:invalid` while it still owns the lease. A failed handler can therefore run up to five times during the outage; see [recovering after a failure-storage outage](#recovering-after-a-failure-storage-outage). Redis counts deliveries per physical entry, including reclaims across worker restarts. Heartbeats preserve the count, and a scheduled retry starts a new entry. A bad quarantine destination retains the source. Monitor and review the quarantine and avoid trimming live stream entries. Acknowledged entries are deleted. Additional consumer groups are unsupported.

Delivery is **at least once**. A process can complete an external effect and die before acknowledgement; handlers must make business effects idempotent. An optional second handler argument exposes the transport identity and cooperative ownership-loss signal:

```ts
import { Job, type JobContext } from '@getstrata/core/queue';

class Deliver extends Job<{ businessId: string }> {
	static override jobName = 'application.deliver';
	async handle(payload: { businessId: string }, context: JobContext) {
		context.signal.throwIfAborted();
		// Use payload.businessId for durable business deduplication.
		// Pass context.signal to supported cancellable I/O.
	}
}
```

### Application services in jobs

Use `defineJob` to declare the services a worker supplies to `handle`. Export
its return value from `src/jobs` and dispatch an instance. Register `NEWSLETTER`
as a binding in your [application service graph](application-providers.md#injecting-services-into-handlers).

```ts
import { defineJob } from '@getstrata/core/queue';

import { NEWSLETTER } from '../services/tokens.ts';

const SendWelcome = defineJob({
	name: 'application.send-welcome',
	dependencies: { newsletter: NEWSLETTER },
	async handle(payload: { email: string }, { signal }, { newsletter }) {
		await newsletter.welcome(payload.email, signal);
	},
});

export default SendWelcome;
```

```ts
await queue.dispatch(new SendWelcome(), { email: user.email });
```

Both drivers resolve dependencies inside each attempt, after verifying the
job's identity and establishing its tenant. Application-lifetime services are
shared within that application. Execution-lifetime services belong to the
attempt and their owned resources close at settlement. Missing dependencies
fail the attempt under its configured retry policy. Keep database work on
`context.database`, `context.withTenantDatabase` or `context.tenantDatabase`
so the attempt's database policy applies.

Jobs declared with `class extends Job` can continue to use `context.services`
for the read-only application container, with the framework services and the
ones declared in `providers`.
A discovered class constructor or an explicit job factory also receives that
container. A factory that throws fails permanently and the worker records the
failure once. Construct producer instances without resolving worker services.

`context.jobId` combines the queue namespace and a generated identity. Both inline and Streams producers use this format. Inline jobs need no Redis connection. The ID survives reclamation, automatic retries and manual replay. Ownership loss or forced close aborts the signal. Handlers must cooperate with cancellation. Graceful stop drains the admitted handler before closing.

Redis persistence, replication/failover, memory, and eviction settings determine storage durability; configure queue Redis without eviction and alert on pending age, failed jobs, quarantine growth, and replication failures. Queue depth for Streams counts queued, **in-flight**, and scheduled retry entries; per-priority snapshots are atomic during transitions. Use a dedicated non-sharded Redis deployment; Redis Cluster is not qualified by this implementation's cross-key scripts. Streams retries persist the next attempt and its due time in a per-priority sorted set (`:stream:retries`), fenced against expired or replaced ownership, before acknowledging the current entry. Workers compute linear backoff from `backoffMs * nextAttempt`, and randomly select 75% to 100% of that delay, rounded down to whole milliseconds with a minimum of 1 ms when backoff is positive. A zero backoff remains immediate. Workers release ownership during the wait. Redis [server time](https://redis.io/docs/latest/commands/time/) sets the due time, so worker clock differences do not trigger early execution. Workers atomically promote at most 100 due retries per priority per poll, copying each envelope before removing its schedule. Promotion needs a running worker; downtime delays execution rather than resetting attempts. Job retry settings are read from the currently deployed handler on each attempt. Retry delays must be nonnegative safe-integer milliseconds, with room for the epoch timestamp; invalid values fail without acknowledging the source. Inline dispatch retries immediately inside the process. Redis Streams is the only Redis queue transport.

Every stored message carries its job name, logical job ID, attempt count and payload object. A worker quarantines a message without one of them as `QUEUE_ENVELOPE_INVALID`; it never runs one with a guessed identity. Queue storage has no automatic expiry because it contains unfinished work; sorted-set entries are removed on promotion, leaving no separate payload metadata.

A crash during handler execution still replays the admitted attempt. Terminal SQL recording and Redis acknowledgement remain separate. A crash between them can redeliver the attempt. The delivery key keeps repeated terminal writes for that stream entry in a single recovery row. Delivery remains at least once. Manual SQL replay preserves identity when one was captured, as described below.

## Total job deadlines

A booted application's `queueCapabilities.controller` admits a job with a returned ID, a deadline or a cancellation request on the application's own queue keys (`APP_KEY_PREFIX`), the ones `queue:work` consumes. In a generated app, run this with `bun strata run scripts/deliver.ts` (the job class lives in `src/jobs`):

```ts
import { bootstrapApp } from '../src/bootstrap/createApp.ts';
import Deliver from '../src/jobs/Deliver.ts';

const app = await bootstrapApp({ mode: 'command' });
try {
	const control = app.queueCapabilities.controller;
	if (!control) throw new Error('Job deadlines need QUEUE_DRIVER=redis.');
	const jobId = await control.enqueue(
		new Deliver(),
		{ businessId: 'delivery-123' },
		{ timeoutMs: 120_000 },
	);
	// Store jobId with application-owned tracking if needed.
} finally {
	await app.application.stop({ reason: 'SCRIPT_DONE' });
}
```

`timeoutMs` is an integer from 1 through 2,147,483,647 milliseconds (about 24.8 days). Omit it for no deadline. `queueCapabilities` lists what the configured queue can do, and a capability it lacks is `undefined` rather than a member that rejects: `dispatcher` (every queue; the same object as `app.queue`), `controller` (`enqueue` and `cancel`: only the Streams queue, `QUEUE_DRIVER=redis`, so it is `undefined` with the sync driver) and `failedJobs` (the replay `queue:retry` uses; both framework drivers have it). Code that wires its own queue can call `enqueue` and `cancel` on a `RedisStreamsQueue` constructed with the application's queue keys (`resolveQueueRuntimeConfig(env).queueKeys`); without them it uses the `strata:queue:*` keys.

Admission reads Redis server time and persists one absolute `deadlineAtMs` in the envelope. The lifetime starts at that clock read, includes admission latency, queue waiting, every handler attempt, and retry backoff, and never resets after recovery. Retry schedules are capped at the deadline so a long backoff cannot postpone expiry processing. The optional `JobContext.deadlineAtMs` exposes the same timestamp to handlers.

After a job transaction commits, its registered post-commit callbacks get a separate cooperative deadline (`POST_COMMIT_TIMEOUT_MS`). They can continue after Streams lease loss, job cancellation or the job deadline. Pass the execution context signal to I/O and stop promptly when it aborts. The worker keeps awaiting admitted callbacks and their effects until they settle.

Before calling a handler, workers check Redis time: expired work is recorded as `Streams job deadline exceeded` in SQL failed-job storage and then acknowledged with ownership fencing. Failed SQL recording follows the Streams delivery bound. Live deadlines abort the handler signal using bounded timers that recheck Redis time; clock-read failures abort processing without acknowledging the entry. The worker also checks the deadline after the handler exits, including if an event-loop stall delayed the timer. Expiry is processed by workers, so an outage can delay failure recording.

Handlers must pass the signal to cancellable I/O and support replay. A deadline cannot undo an external side effect, interrupt blocking JavaScript, or terminate a handler that ignores its signal. Workers keep renewing ownership and wait for the handler to finish before recording deadline failure; they do not detach still-running work. Retrying a failed deadline job manually is a deliberate new execution with the same recorded identity and no inherited deadline.

Caller-requested cancellation is described below.

## Durable cancellation requests

Opt in when admitting through `queueCapabilities.controller`:

```ts
const control = app.queueCapabilities.controller; // undefined unless QUEUE_DRIVER=redis
const jobId = await control.enqueue(new Deliver(), payload, {
	cancellable: true,
	timeoutMs: 120_000, // Optional; cancellation does not require a deadline.
});
// After application authorization verifies ownership of this tracked job:
const accepted = await control.cancel(jobId);
```

`cancel` accepts a returned UUID identity in this queue's current namespace. It returns `true` when Redis retains the request, including repeated requests; `false` means there is no control record (completed, not opted in, or unknown). A namespace/identity mismatch throws. The framework supplies transport control, not tenant/shopper authorization: applications must authorize cancellation before calling it. An accepted request does not certify that external effects stopped or were undone. If the reply is lost, repeat the call with the same ID.

Each opted-in unfinished job has one Redis hash (`:stream:control:<uuid>`) recording active/cancelled state and, after retry admission, its latest retry envelope. There is no time-based expiry that could forget cancellation during a long wait. Requests wake a currently scheduled retry by setting its due score to zero; already-promoted retries are not copied again. Queued or reclaimed cancelled work is recorded as `Streams job cancelled` in SQL failed-job storage before acknowledgement. Failed SQL recording retains pending work and its request until the Streams delivery bound. Quarantine removes the control hash when it removes the source entry.

Running workers check cancellation during lease renewal and before terminal processing. Once observed, the handler signal aborts; the worker keeps renewing and waits for the handler to exit. Cancellation also fences deferred retry admission. Observation latency depends on visibility/renewal cadence and Redis availability, so this is cooperative cancellation rather than an immediate interrupt. A handler that completes before observing the request may already have performed its effect. Shutdown/ownership-loss aborts remain distinct from durable cancellation.

Ownership-fenced terminal acknowledgement deletes the control hash together with the stream entry. Metadata is proportional to opted-in unfinished jobs, including quarantined work that needs operator resolution. Do not expire/delete control records of pending or scheduled jobs. Monitor unfinished/quarantined work and control-state errors. Wrong Redis types, missing control state, or incomplete admission writes fail closed; workers retain work for operator repair instead of ignoring cancellation. Redis persistence/failover settings still determine durability. Manual failed-job replay starts new execution controls without inherited opt-in state; a recorded identity is preserved.

Ordinary `dispatch` and `enqueue` without cancellation allocate no control hashes. Cancellation requires the Redis driver.

## Quarantine

The Streams worker can quarantine an entry or record a failed job, depending on the reason.

| Message                                                                                               | Outcome                                                      |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Not a queue envelope: malformed JSON, unknown fields, missing or wrong field types                    | Quarantined, `QUEUE_ENVELOPE_INVALID`                        |
| Handoff missing where required, tampered, from another key or audience, or present without a verifier | Quarantined, `QUEUE_HANDOFF_INVALID`                         |
| Cancellable Streams job whose id cannot address its cancellation state                                | Quarantined, `QUEUE_CONTROL_INVALID`                         |
| Job ran, but its failure or retry still could not be stored on the fifth Streams delivery             | Quarantined, `QUEUE_FAILURE_STORAGE_UNAVAILABLE`             |
| Verified job this worker does not know                                                                | Failed job under its own name, `Unknown job "<name>".`       |
| Tenant that cannot be resolved                                                                        | Failed job, after retries when the lookup failed temporarily |

Quarantine holds raw entries for review and deletion; it never replays them. A job this worker does not know is valid work for a
release that knows it: deploy that release, then run `queue:retry <id>`.

- `bun strata queue:quarantined [limit]` lists the newest messages of each priority (50 by
  default, at most 1000) with an id, the reason, the time and a preview.
- `bun strata queue:forget-quarantined <id>` deletes one message.
- `bun strata queue:flush-quarantined --force` deletes every quarantined message and prints the count.
- `bun strata queue:recover-quarantined --force` records each `QUEUE_FAILURE_STORAGE_UNAVAILABLE`
  message as a failed job, then deletes it from quarantine.

The commands use `REDIS_URL`. Applications can call
`createRedisQueueQuarantine({ redisUrl, keys })`. Each `<queue>:stream:invalid` entry
contains `sourceId`, `payload` and `reason`. Monitor the `quarantined` state in
[queue metrics](RUNTIME-METRICS.md).

### Recovering after a failure-storage outage

While SQL cannot store a terminal failure, or Redis cannot store a retry (for example a job whose
`backoffMs` gives a delay Redis refuses), the worker leaves the entry pending, so the handler can run
again on each delivery, up to five deliveries, before the entry is quarantined with
`QUEUE_FAILURE_STORAGE_UNAVAILABLE`. The limit counts only deliveries on which the job's own code ran:
an execution that cannot start, such as during a database outage, is redelivered until it can. Handlers
must tolerate those extra runs. Whatever a handler throws is recorded: a value with no string form
(a null-prototype object, a throwing `toString`, a revoked proxy) is stored as
`Unprintable thrown value (NonError).` Once failure storage is back, run `bun strata queue:recover-quarantined --force`.
It boots the application and, for each of those messages, checks that the payload is still a
queue envelope and that the application admits its identity handoff, records a failed job
with the exception `Failure storage was unavailable through the Streams delivery limit;
recovered from queue quarantine.`, and only then deletes the message. The worker's own
error is not kept. The failed job takes the job id the worker used and the worker's delivery
key for the source entry, so running the command again, including after it stopped between
the write and the deletion, keeps one row. A storage failure stops the command and leaves
the remaining messages in quarantine. A message that fails a check stays quarantined, and
the command prints its id and the check. Run `queue:retry <id>` for each recorded job to
run it again.

`queue:retry` refuses a failed job from a Streams delivery while a
`QUEUE_FAILURE_STORAGE_UNAVAILABLE` message that would record the same delivery key is still
in quarantine, and names that message. This happens when recovery stopped between its write
and the deletion, or when the worker's own write succeeded without confirmation. Replaying
the row then would let the next recovery record, and run, the job a second time. Finish
recovery with `queue:recover-quarantined --force`, then retry. The check reads the quarantine
through `REDIS_URL`; rows without a delivery key, such as inline failures, need no check.

## Failed-job identity and replay

Migrate the `failed_job` table before starting workers. Workers and `bun strata queue:failed` check that the recovery connection can read `delivery_key` and report a migration or database configuration error on failure. The starter's `0001_account_schema` creates the unique delivery key and the `failed_at` listing index.

Run `bun strata queue:flush-failed --force` to delete every failed job.

Recovery-row IDs (`FailedJobRecord.id`) are `number | string`: PostgreSQL SERIAL
returns a number and BIGSERIAL returns lossless decimal text. Pass the returned ID
unchanged to retry/delete, and keep large CLI IDs as text. Numeric inputs must be
positive safe integers; canonical decimal strings may span the positive PostgreSQL BIGINT
range through `9223372036854775807`. Do not convert a BIGINT identity with `Number`.

Inline and Streams failures, including cancellation and expiry, store their logical ID in `failed_job.job_id`. When switching from inline to Streams, keep the same `APP_KEY_PREFIX` so Streams can replay these jobs. Streams rejects unscoped IDs and IDs from other namespaces and leaves the record in SQL.

`queue:retry` replays through the queue's `failedJobs` capability, `retryFailedJob(job, record)`. On Streams it admits the job again under the stored ID, resets attempts to zero and clears deadlines and cancellation settings; priority may change within a namespace, and a row with a null ID is dispatched with a new one. The sync driver runs the job inline under the stored ID and keeps the row, refreshed, when it fails again. An application that binds its own queue to `CORE_QUEUE_TOKEN` has this capability only if it also binds a replayer to `CORE_FAILED_JOB_REPLAYER_TOKEN`; without one, `queue:retry` says so and leaves the record in SQL, and never replays through the framework queue instead.

Direct callers of `FailedJobService.retry(id, callback)` receive the record and should pass it to `queueCapabilities.failedJobs.retryFailedJob(job, record)`, which keeps `record.job_id` and the signed handoff. Admission must succeed before the SQL recovery row is deleted. Redis admission and SQL deletion remain separate: lost replies, deletion failures, and concurrent operators can admit duplicate copies with the same logical ID. This ID is a deduplication key for handlers, not an exactly-once guarantee or an admission lock. Authorize manual replay of cancelled jobs explicitly and make business effects replay-safe.

## Operational observations

Each retried failure logs `Queue job attempt failed` at info level, so the default `LOG_LEVEL=info` shows it, and a terminal failure logs `Queue job failed` at error level. A job therefore writes at most one line per attempt. Both include `jobName`, `jobId`, the one-based `attempt` and `nextDelayMs`; terminal attempts have a null delay. These lines, `Queue failure storage unavailable` and `Queue reservation could not settle` also carry `errorName`, the class name of what was thrown (`NonError` for a thrown non-Error, `QueueJobCancelledError` or `QueueJobDeadlineError` for a Streams cancellation or expiry), and `codes`, the recognised transport codes found on the error and its causes (for example `ERR_POSTGRES_CONNECTION_REFUSED` during a database outage, or `ERR_POSTGRES_AUTHENTICATION_FAILED` when the server rejects the login with an SQLSTATE of class 28). Queue failure logs omit payloads, messages and stacks.

Workers warn when a Redis connection is lost and when polling resumes. Warnings are limited to one outage and recovery pair per 30 seconds. `connectionMetrics()` reports the worker-local outage count and current availability: `{ outages, unavailable }`. The worker transport that `queue:work` boots exposes the same snapshot as `worker.connectionMetrics()` on the booted application (`app.bootstrapApp({ mode: 'worker' })`, which `queue:work` calls); it is `undefined` until the application has acquired the worker. A process that boots the worker itself can read it on each scrape and publish it with its own metrics registry, or pass the transport to `createMetricsRoutes({ queueWorker })`; the counter counts every outage, including those inside a suppressed warning window. The warning records also include the cumulative `strata_queue_worker_redis_outages_total` counter for log-based monitoring.

`queue:work` serves no HTTP unless you set `QUEUE_METRICS_PORT` (an integer from 0 to 65535; 0 picks a free port). It then serves `GET /metrics` on that port, on `127.0.0.1` unless `QUEUE_METRICS_HOST` names another address, and logs `[queue:work] Serving metrics at <url>` once the application has booted. The listener follows the HTTP application's `METRICS_TOKEN` rule: when the token is set, a scrape must send `Authorization: Bearer <METRICS_TOKEN>`; production requires the token, and `queue:work` refuses to start without it. A refused scrape gets 401, any other path 404. An invalid port or host stops the command before it boots. The listener stays up while the worker drains and closes after the application. It exposes `strata_queue_worker_redis_outages_total` (counter) and `strata_queue_worker_redis_unavailable` (gauge, 1 while the worker's Redis connection is lost), and, when `REDIS_URL` is set, the shared queue gauges described in [runtime metrics](RUNTIME-METRICS.md). The HTTP metrics endpoint separately measures Redis availability through `strata_queue_collector_success`.

The SQL outbox worker (`outbox:work`, `SqlOutbox.work()`) keeps polling through a database outage. A poll that fails only because the database is unreachable (a refused, lost or shutting-down connection) or rejects the login (SQLSTATE class 28, such as a wrong password or a role that may not log in) waits and polls again: the first wait is the poll interval, each later one doubles, up to 5 seconds (or the poll interval, if longer). A rejected login is treated as an outage because credentials can be rotated, or a role re-enabled, while the worker runs, and a restart would read the same configuration. The first failed poll of an outage logs `Outbox database connection lost` with `errorName` and `codes` (`ERR_POSTGRES_AUTHENTICATION_FAILED` for a rejected login), and the first poll that reaches the database again logs `Outbox database connection recovered`. Warnings are limited to one outage and recovery pair per 30 seconds, and both carry the cumulative `strata_outbox_worker_database_outages_total` counter. Cancellation ends a wait at once, so shutdown is not delayed by the backoff. Any other failure ends the loop and the command. A delivery that was running when the database went away keeps its lease row; once the lease expires, another poll claims it again, so its listener can run again (at-least-once).

See [runtime metrics](RUNTIME-METRICS.md) for opt-in bounded Redis queue snapshots and authenticated scrape wiring. Shared gauges, capped inflight samples, omitted unavailable values and stream-residence age have explicit semantics; they are not end-to-end delivery guarantees.

## Recovering failed outbox deliveries

The default retry budget is five attempts. A retryable failure schedules the next attempt after 1, 2, 4 and 8 seconds respectively, plus processing and polling time. A dependency outage can exhaust this budget in about 15 seconds. Set `outbox.maxAttempts` and `outbox.retryDelayMs` in `defineApp` to fit the recovery window. The delay doubles after each failure up to five minutes. Existing deliveries keep the attempt limit recorded at publication.

Check the worker log for `Outbox delivery will retry` and `Outbox delivery failed`. Use the event ID, listener, attempt, next delay and bounded reason code to correlate a failure with application logs. Include safe diagnostic codes at the point where a listener calls a dependency. Keep credentials and event payloads out of logs.

Run `bun strata outbox:failed` to inspect up to 50 failed deliveries. Supply a limit up to 100 to change the page size. The command displays identifiers, attempts, and an error code. Run `bun strata outbox:replay <event-id> <listener>` to schedule a specific failed listener again. Confirm the listener is safe to repeat before replaying it.

Run `bun strata outbox:prune [retention-days] [limit]` periodically to delete
completed events and their delivery rows. Each invocation deletes at most
1,000 events by default. It keeps events for at least seven days after every
delivery completes. Use positive whole numbers to configure retention up to
36,500 days and a batch size up to 1,000. For RLS applications the command uses
the operations connection, which needs DELETE on `strata_outbox_event`.
Pending, processing and failed deliveries keep their event available. After an
event is pruned, the same event ID can be published again. Set retention to
cover the period during which a producer may retry publication.

With tracing enabled, a Streams message or outbox event can carry the publishing trace identity across retries. The outbox migration includes a nullable `traceparent VARCHAR(55)` column on `strata_outbox_event`. Add that column in an application migration before starting these workers against an existing table.

## Diagnosing delivery failures

Run `bun strata queue:failed` to see the recovery row, logical job ID and failure category. Correlate retries by logical job ID. Use the current row ID for `queue:retry`. Recovery rows can change across retries. Use opaque identifiers and keep job names and exception class names free of sensitive information. The worker reports the attempt, retry delay and recognized transport codes. Set `LOG_LEVEL=debug` for successful job durations. Keep raw SQL failure records restricted to trusted operators. They can contain exception text, stack traces and payload data.

For a local application, run `bun strata queue:failed <id> --show-reason` with `APP_ENV=local` to display the first line of the stored exception for one recovery row. The command uses the application's existing queue recovery connection and requires a local, non-production boot. It limits the reason to 240 characters, replaces terminal control characters and omits the stack and job payload. Exception messages can contain sensitive data. Use the option only with a trusted local database and keep the output private.

### Operations dashboard

`readQueueDashboard(redisUrl, failedJobs, { queueKeys, worker })` from
`@getstrata/core/queue/queueMetrics` combines the bounded Streams snapshot,
the failed-job count and an optional local worker snapshot. Each source is
sampled separately. The Redis read deadline does not cover the database query.
Pass the worker transport owned by this process, or omit it in a web process.
A missing worker is reported as `null`.

`worker.snapshot()` also works while Redis is offline. It reports lifecycle flags,
concurrency, active attempts, the number started, the time of the last successful
poll in Unix milliseconds and Redis outages. Attempt counts include redeliveries.
A busy worker with all slots occupied need not poll. Scrape each worker separately
and do not treat the poll time alone as a liveness probe.

Restrict this data to authorized operators. Use `queue:failed`, `queue:quarantined`
and `outbox:failed` for individual failures.

## Durable chains, batches and unique jobs

For short database jobs, use the [SQL outbox](#recovering-failed-outbox-deliveries). Add
`createJobFlowMigration('job_flows')` after the outbox migration and grant the runtime role
`SELECT, INSERT, UPDATE` on `strata_job_flow`. Strata requires PostgreSQL 19 or later.
Import `JobFlows` and the migration factory from `@getstrata/core/queue/publicQueue`.

Register **only** job classes intended for this system listener. Use `defineJob` or
zero-argument `Job` subclasses with a stable static `jobName`. Register the listener
on both producer and worker, then run `outbox:work`. Define the job registry once
per application. Use that same declaration to bind the publisher. An unrelated
declaration with the same listener name is rejected. Each boot resolves its own
publish-only service.

```ts
import { APPLICATION_OUTBOX } from '@getstrata/bootstrap/application';
import { JobFlows } from '@getstrata/core/queue/publicQueue';

const invoices = JobFlows.define(APPLICATION_OUTBOX, [ImportInvoice, RecalculateTotals]);
// In defineApp, include invoices.listener in outbox.listeners.

// In a module route factory, use the application's services.
const flows = invoices.using(services.outbox);

// In an application transaction
const id = await flows.chain(
	tx,
	[flows.step(ImportInvoice, { invoiceId }), flows.step(RecalculateTotals, { invoiceId })],
	{ name: 'Invoice import', unique: `invoice:${invoiceId}` },
);

const batchId = await flows.batch(
	tx,
	invoiceIds.map((invoiceId) => flows.step(RecalculateTotals, { invoiceId })),
);
```

- A chain publishes the next step only when its predecessor succeeds. A batch makes
  all steps independently eligible at commit. Run multiple outbox workers for parallelism.
  Each plan takes 1 to 128 steps and at most 256 KiB of serialized data.
- `flows.unique(tx, key, JobClass, payload)` schedules one job. All three methods return
  the flow ID, or `null` if an active flow in the same tenant already holds that key.
  A rollback discards the admission and its key.
- Read `await flows.status(tx, id)` for totals, completed and failed counts, cancellation
  and completion. Failed steps retain uniqueness for operator replay via `outbox:replay`.
  `await flows.cancel(tx, id)` releases the key, skips pending work and rolls back an
  active step if cancellation wins the race to commit. Existing external effects cannot
  be undone. Completion and cancellation erase the plan and key. Retain the remaining
  progress records according to your application's database retention policy.
- Flow jobs use the outbox's retry policy, lease and system actor. RLS applications must
  dispatch from a tenant transaction. The worker resolves that tenant again and never
  runs flow jobs in an operations session. For non-RLS deployments use the same
  application owner for publishing and delivery. A separately configured operations
  owner in non-RLS mode makes unscoped flow admission fail.
  Recheck business authority at execution.
  Use `context.flow.transaction` for step writes and `context.jobId` for external
  idempotency. A committed step survives redelivery without running again. Overlap
  middleware also holds a PostgreSQL lock through settlement between flow jobs.
  Use a single delivery path for work requiring this guarantee.
