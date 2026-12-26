# Runtime metrics

`metrics: true` in `defineApplication` serves bounded HTTP observations on `GET /metrics`, with no
runtime collectors enabled. When `METRICS_TOKEN` is set, every scrape needs
`Authorization: Bearer <METRICS_TOKEN>`, in every environment; production and staging refuse every
scrape while it is unset. Responses are private operational data and use `Cache-Control: no-store`.
Invalid authorization never starts collection.

Each application owns its HTTP registry, so two applications in one Bun process do not mix
request counters or histograms. `DB.withQueryMetrics(async (snapshot) => { await Product.all(); return snapshot(); })`
counts the database statements of one piece of work.

## Collector ownership

`metrics: true` serves the HTTP observations only. To add collectors, pass them as `metrics`
in `defineApplication`:

```ts
import { defineApplication } from '@getstrata/framework/application';

const redisUrl = process.env.REDIS_URL;
if (!redisUrl) throw new Error('REDIS_URL is required');

export default defineApplication({
	name: 'shop',
	metrics: {
		queue: { redisUrl, timeoutMs: 1000 },
		// After explicitly deploying these schemas:
		// outbox: { sampleLimit: 500, timeoutMs: 1000 },
		// failedJobs: { sampleLimit: 500, timeoutMs: 1000 },
	},
});
```

The application creates lazy collectors, opens no connection, schema or worker for them, and
closes them while it drains, before the database. A Redis scrape owns its own short-lived
connection and closes it when its deadline settles. Enabling observations does not migrate an
outbox, activate durable listeners or grant SQL privileges. Absent schemas report collector
failures; there is no fallback query or process-local replacement.

## Opt-in shared Redis queue observations

Enable them with `queue` in the `metrics` of `defineApplication`, as above.

Queue metrics are opt-in. The collector reads Redis Streams without creating groups, acknowledging jobs, logging payloads or querying SQL. Generated apps expose HTTP metrics by default.

Each snapshot reads the three namespaced priorities. One deadline (default 1 second, configurable 1–5,000 milliseconds) covers connection establishment and all reads; the dedicated Redis client closes on success, error or timeout and does not reconnect. Concurrent authorized scrapes share the in-progress collection. The low-cardinality renderer never includes consumer, tenant or job identities, keys, payloads or URLs.

Each priority is read atomically through one Lua invocation; the three priorities are not a single cross-priority instant. Reads use cardinalities, rank-based retry counts, at most 501 pending entries, one oldest stream entry and one retry member/score. The retry member is never returned from Lua or parsed; the queue protocol stores the envelope as that member, so its size still affects transient Redis-side work. They do not use KEYS, scan jobs, parse retry payloads or enumerate consumers. Redis documents [bounded XRANGE reads](https://redis.io/docs/latest/commands/xrange/), [ZCOUNT cost](https://redis.io/docs/latest/commands/zcount/) and [XPENDING's consumer-enumerating summary cost](https://redis.io/docs/latest/commands/xpending/); this collector uses the bounded range form of XPENDING instead. These commands still consume Redis capacity: measure scrape frequency/cost with the target deployment. Redis Cluster hash-slot compatibility is unchanged from the existing queue protocol; no new Cluster support is claimed.

## Queue worker metrics

The stock `queue:work` command opens a metrics listener only when `QUEUE_METRICS_PORT` is set:

```sh
QUEUE_METRICS_PORT=9464 METRICS_TOKEN=... bun strata queue:work
curl -H "Authorization: Bearer $METRICS_TOKEN" http://127.0.0.1:9464/metrics
```

It binds to `127.0.0.1` unless `QUEUE_METRICS_HOST` is set (for example `0.0.0.0` in a container that Prometheus scrapes over the network). The format, names and `METRICS_TOKEN` rule are those of the HTTP application's `/metrics`. Production requires `METRICS_TOKEN`; `queue:work` refuses to start without it. Refused scrapes get 401 with `WWW-Authenticate: Bearer`, because this port serves nothing else. Port 0 picks a free port; the command logs the URL. An invalid port or host stops the command before boot.

- `strata_queue_worker_redis_outages_total`: Redis connection outages this worker has observed since it started, counted even when the warning log was suppressed. Process-local: scrape every worker and sum `rate()` across them.
- `strata_queue_worker_redis_unavailable`: 1 while this worker's Redis connection is lost, 0 otherwise. Absent until the application has acquired its worker. A snapshot that cannot be read sets `strata_queue_worker_collector_success` to 0.
- With `REDIS_URL` set, the shared queue gauges below (`strata_queue_collector_success`, `strata_queue_jobs` and the rest) for the worker's namespace. They are shared across workers: use `max` or one designated target.

## Metric semantics

- `strata_queue_collector_success`: 1 on successful collection, 0 on dependency/configuration/timeout failure. On failure all queue observations are omitted, rather than reported as empty or stale. HTTP metrics remain available with status 200; alert on this gauge as well as Prometheus `up`. With the collector disabled this gauge is absent.
- `strata_queue_unfinished_jobs{priority}`: exact retained stream entries plus scheduled retries, excluding quarantine and SQL failed-job records. For Streams, acknowledged entries are removed by the queue protocol; externally deleting or acknowledging entries outside that protocol invalidates interpretation.
- `strata_queue_jobs{priority,state}`: `ready`, `inflight_sample`, `retry_due`, `retry_waiting`, `quarantined`. Due/waiting is measured with Redis server time. Quarantine is protocol-invalid/dead-letter Redis state, not all handler failures recorded in SQL.
- `strata_queue_inflight_sample_capped{priority}`: Streams inflight reads return at most 500 entries. A value of 1 means `inflight_sample` is a lower bound and `ready` is unavailable/omitted. Even when capped, unfinished/retry/quarantine counts remain exact. State values must not be summed into an exact total when capped.
- `strata_queue_retry_actionable_lateness_seconds{priority}`: Redis-server time minus the earliest positive retry due score, clamped to 0 when none is due. This measures promotion/cleanup lateness, not job lifetime or handler duration. A zero due score is the queue protocol’s immediate cancellation-cleanup sentinel: when it is first, lateness is unavailable and omitted, while the due count remains available. No retry payload is parsed or exposed.
- `strata_queue_oldest_stream_entry_age_seconds{priority}`: Redis-server residence age of the oldest current stream ID; 0 when empty. It includes retained inflight entries. Retry promotion creates a new stream ID, so this is **not** original job lifetime or time since the initial dispatch. Scheduled retry wait time is not included in this residence age.

Priorities are fixed `high`, `default`, `low`. These are shared application-namespace gauges: if multiple processes scrape the same Redis namespace, use `max` or one designated target, **not sum across replicas**. HTTP request counters remain per process and can be summed across replicas. Snapshot reads are observational and require only access to the relevant queue protocol keys/commands, not database privileges or a tenant bypass.

## Operational limits

Metrics describe supported observations, not production capacity guarantees. Use
infrastructure exporters for persistence, server connection capacity and backup
health. Configure alert routing and thresholds for your deployment; measure sustained
scrape/load costs and exercise worker recovery before promotion.

### Rehearsing discovery and alert delivery

Run the local rehearsal with Prometheus and Alertmanager on `PATH` (or set `PROMETHEUS_BIN`
and `ALERTMANAGER_BIN` to their executables) and a loopback Redis test service.

```sh
scripts/with-host-env.sh bun scripts/verify-monitoring-recovery.ts
```

Three independent HTTP processes expose authenticated metrics. Prometheus discovers them
through a file that adds and removes a target during the run. A loopback proxy disconnects
their collectors from Redis. The rehearsal checks that all three HTTP targets stay up, the
queue collector reports failure, and both raw and recorded backlog series disappear.
Alertmanager must deliver a firing webhook and a resolved webhook to the fixture receiver.
After recovery, all replicas report the original backlog and the recording rule emits its
value once. The rehearsal checks the Redis entries themselves and deletes its own key.

In the deployed rehearsal, record the target discovery and permissions, scraper `up`,
collector-success, and alert state alongside timestamps from the real receiver and the
owning team's response. Test a target disappearing from discovery separately from a reachable
target losing its collector. Group shared observations by the actual queue namespace or SQL
source. Compare the observed recovery time, ingestion volume, process memory, scrape latency
and dependency cost against the deployment's budgets during a sustained workload. The local
script uses short intervals and a synthetic backlog. Use workload and infrastructure evidence
to set alert thresholds.

## Opt-in SQL outbox observations

Enable it with `outbox` in the `metrics` of `defineApplication`:

```ts
import { defineApplication } from '@getstrata/framework/application';

// Queue and outbox options may be enabled together; their failures are independent.
export default defineApplication({
	name: 'shop',
	metrics: { outbox: { sampleLimit: 500, timeoutMs: 1000 } },
});
```

The application supplies the collector's read-only observation runner and closes the
collector during shutdown, before the database.

This is an explicit **platform-wide** observation using the framework's existing transaction-local migration bypass. It must run outside business/tenant transactions and uses the bound runtime connection with SELECT access to the installed outbox schema; no administrative URL, superuser or BYPASSRLS role is needed. It never invokes a listener, writes a delivery, loads event payloads or enumerates tenants/listeners. It runs in this scoped transaction; delivery mechanisms are unchanged.

`sampleLimit` is 1–1,000 (default 500). One SQL snapshot, using database wall-clock time, reads at most limit+1 records from each of six indexed state ranges. Completed history is excluded. Existing `(status,available_at,event_id,listener_name)` and `(status,lease_until,event_id,listener_name)` indexes are required; the framework schema migration creates them. No schema change is needed. Real restricted-role RLS `EXPLAIN ANALYZE` regressions with 20,000 completed and 1,000 pending deliveries verify index seeks and capped row reads. Keep database statistics current and measure the plan/scrape cost against your production distribution.

- `strata_outbox_collector_success`: 1 on success; 0 on timeout, missing schema or collection failure. Failure omits all outbox observations, preserves HTTP and any successful queue observations, and logs no database error text.
- `strata_outbox_deliveries_sample{state}`: capped count for `pending_due`, `pending_waiting`, `processing_active`, `processing_expired`, `processing_unleased`, `failed`. Pending states split at `available_at <= database_now`; processing states split at `lease_until <= database_now`, with null leases reported separately. These are delivery counts, not unique events. Failed deliveries require explicit operator replay; they are not due jobs.
- `strata_outbox_sample_capped{state}`: 1 when the count is a lower bound; 0 when that state's count is exact at the snapshot. Never sum capped values into an authoritative backlog total.
- `strata_outbox_actionable_lateness_seconds{state}`: oldest due-time lateness for pending_due or lease-expiry lateness for processing_expired; 0 when empty. Indexed ascending selection retains the oldest boundary even when the count is capped. This is not original event age, execution duration, or the time a failed delivery entered terminal failure. Other states omit this measurement.

All values are shared-schema platform gauges: use one designated collector or `max`, not sum across replicas. No tenant, event, listener, SQL, payload or secret labels are exposed. Metrics routes remain bearer-authenticated, and the default is still HTTP-only.

A 1–5,000ms deadline (default 1,000ms) bounds the scrape result. Collection uses a read-only transaction with a transaction-local [Postgres statement timeout](https://www.postgresql.org/docs/16/runtime-config-client.html), restored automatically on transaction completion/rollback. The collector passes its deadline signal through the selected session transaction's native cancellable acquisition. A timed-out Bun pool wait is removed without admitting a later callback; unsupported checkout adapters fail collection explicitly. It still refuses another transaction while cancellation/rollback/release is settling. `close()` stops new collection and waits for release; integrate it before pool closure and within the application's hard shutdown deadline. Admission/SQL/rollback network operations can still outlast the response deadline; this is not a claim that every underlying resource is released at that instant. Native connection/network timeout and infrastructure supervision still matter during a server outage.

## Password reset dispatch

Applications with `metrics` also report their password-reset
dispatcher. These are process-local values with no labels:

- `strata_password_reset_pending`: accepted reset tasks that have not settled.
- `strata_password_reset_max_pending`: `PASSWORD_RESET_MAX_PENDING` (default 32, 1 to 1024).
- `strata_password_reset_dropped_total`: requests dropped because the dispatcher was full. The
  client still receives the neutral response. Alert on any increase.

A snapshot that cannot be read sets `strata_password_reset_collector_success` to 0. Sum
`dropped_total` across replicas; compare `pending` with `max_pending` per process.

## Opt-in SQL failed-job observations

```ts
import { defineApplication } from '@getstrata/framework/application';

export default defineApplication({
	name: 'shop',
	metrics: { failedJobs: { sampleLimit: 500, timeoutMs: 1000 } },
});
```

As with outbox observations, the application supplies the read-only observation
runner and closes the collector during shutdown.

The collector observes retained records in the framework's **global** `failed_job` table, not pending retries, Redis quarantine, unique logical job IDs, or a cumulative failure counter. It reads only IDs with the failed-job table projection, ordering by the existing ID primary key and fetching at most `sampleLimit + 1` records. It never loads payloads or exceptions, dispatches a retry or deletes a recovery record. No migration or added index is required for the standard schema.

- `strata_queue_failed_job_collector_success`: 1 on success; 0 on failure/timeout, missing table or incompatible schema. Failed observations are omitted, and HTTP/other successful observations remain available.
- `strata_queue_failed_jobs_sample`: capped retained-record count; exact when the cap flag is 0, a lower bound when it is 1.
- `strata_queue_failed_jobs_sample_capped`: whether more than the configured number of records were visible in the snapshot. The configured limit is 1–1,000 (default 500).

These are shared-database gauges. Use one designated collector or `max` across replicas reading the same schema; never sum them into a backlog total. No job/tenant/priority/error labels or IDs appear. Failed records require operator replay/removal; this collector deliberately emits **no age**. The standard schema lacks a time index that supports a bounded oldest-failure query, and oldest ID is not oldest failure time. Do not invent an age from that ordering or label terminal failed records as automatically actionable work.

On Postgres, using the existing runtime role's SELECT access; there is **no RLS bypass** or administrative credential. A metadata lookup requires a persistent, ordinary global table with a valid single integer-ID primary key and no enabled RLS. RLS-enabled, partitioned, temporary/unlogged, view-backed or differently keyed schemas fail explicitly, rather than producing a misleading hidden zero or falling back to a table sort. A transaction-local ACCESS SHARE lock prevents concurrent DDL/schema/RLS changes between validation and projection. The lock and catalog validation are Postgres mechanisms; the ordinary data read uses the ORM.

The collector and outbox observations share one internal read-only lifecycle: a 1–5,000ms response deadline (default 1,000ms), native cancellable checkout, transaction-local statement timeout, rejection of any active framework or raw connection scope, one unsettled transaction per collector and `close()` draining release/rollback. Outbox's existing narrowly scoped platform bypass remains confined to its callback; the shared helper contains none. Authorized concurrent scrapes of a route instance coalesce. Collection does not write data; local settings/locks restore on settlement. Underlying SQL/rollback/network cleanup can outlast the response deadline, so lifecycle hard deadlines and infrastructure supervision still matter. The row limit bounds returned IDs, not all physical index/MVCC work in a bloated or poorly maintained database; keep vacuum/statistics healthy and qualify costs against the production distribution.
