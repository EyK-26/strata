# Runtime and operations audit (area `runtime-ops`)

Scope: src/core/{runtime,lifecycle,config,events (in-process),scheduler,mail,notifications,storage,
media,logging,tracing,metrics,audit,admin,cache (production behaviour),jobs}; src/bootstrap
application/provider/discovery/health/metrics/cron wiring; LIFECYCLE, APPLICATION-OWNERSHIP,
RUNTIME-METRICS, SCHEDULER, REDIS-CACHE, STORAGE, TRACING, PRODUCTION, INTEGRATIONS docs.
Repo HEAD fd925219. All scripts are in
`/tmp/claude-0/s/584444167283/scratchpad/audit/runtime-ops/` and import framework code by
absolute path. Postgres database `audit_runtime_ops` (dropped afterwards); Redis keys
`strata:audit:runtime-ops:*` (deleted, none left).

Ledger items not re-reported: OB-01..05, QP-01..05, QQ-01/02 (QP-04 scheduler skip is known).

---

### OPS-02 Resource journal cost is super-linear in concurrent executions (throughput collapse at a few hundred in-flight requests)
- Severity: critical   Category: performance
- Evidence: src/core/runtime/resourceJournal.ts:75 (one app-wide `resources` Map for every live execution), :273 (`finalizeGroups` calls `pruneGroups()` after every execution/task finalization), :603-625 (`pruneGroups`: `while (changed)` over every task group, each calling `groupResources()` = `[...this.resources.values()].filter(...)` at :500 and `[...this.definitions.values()].some(...)`), :504-527 (`blockedGroups` walks every resource and its `requires`), :539-546 (`reverseResources` copies and sorts all resources), :321-326 (each `acquire` scans all resources for a duplicate name), :475-497 (`view()` copies all resources; called by `publish()` on every change, src/core/runtime/application.ts:839-845). Every DB transaction acquires a journal resource (src/core/database/transactionSession.ts:800 `task.acquire({ name: 'database.transaction.pin' ... })`) and every HTTP request is an `application.run` (src/bootstrap/persistenceInvocation.ts:18).
- Proof:
  `bun pgConcurrency.ts` (real Postgres, pool max 50, each execution one `transaction` running `pg_sleep(0.02)`; ideal wall = K/50*20ms):
  ```
  K=100  wall=293ms   ideal~40ms   perTx=2928us
  K=400  wall=1328ms  ideal~160ms  perTx=3321us
  K=800  wall=5035ms  ideal~320ms  perTx=6294us
  K=1600 wall=21679ms ideal~640ms  perTx=13549us
  ```
  `bun concurrency.ts` (K concurrent `app.run`, each `scope.acquire` of one trivial resource):
  ```
  K=250  settle=271ms    perExecution=1313us
  K=500  settle=1566ms   perExecution=3380us
  K=1000 settle=10685ms  perExecution=11140us
  K=2000 settle=100753ms perExecution=51385us
  ```
  Control `bun concurrency2.ts nopin` (no resources): flat 60-140us per execution up to K=1500.
  CPU profile of K=1000 (`bun --cpu-prof concurrencyProf.ts`): 39.7% self in `groupResources` (resourceJournal.ts:499) plus 49.6% in the Map spread iterator it drives; `blockedGroups` 1.3%, `pruneGroups` 0.7%.
- Impact: any traffic spike (a slow dependency, a cold cache, a deploy) that raises in-flight requests into the hundreds turns into seconds of pure bookkeeping CPU on the single JS thread; latency grows with load, clients time out and retry, and the process cannot recover until load drops. This caps a node at a few hundred concurrent transactions regardless of hardware.
- Simplest fix: give each execution its own journal (or index resources by group key, `Map<groupKey, Set<Resource>>`) and keep a reverse-dependency count per group so pruning and blocking are O(resources of that group); drop the duplicate-name scan in favour of a per-group name set; make `publish()` lazy (compute the snapshot on read of `state`). Add a regression test asserting per-execution cost at K=2000 is within a small factor of K=100 (deterministic counter of iterations, not wall time). Not breaking.
- Effort: M

### OPS-03 Failed per-execution resources accumulate forever and make every later request slower (quadratic degradation during an outage)
- Severity: high   Category: bug / performance
- Evidence: src/core/runtime/resourceJournal.ts:388-395 (an `open` that throws marks the resource `unknown` and records `ACQUISITION_OUTCOME_UNKNOWN`), :585-591 (a failing `close` records `RESOURCE_CLEANUP_FAILED`), :643-651 (`record` filters only non-unknown acquisition failures of task groups; cleanup failures and unknown outcomes always reach the app), :263-271 (only `released`/`discharged` resources are deleted, so `unknown`/failed ones and their groups stay); src/core/runtime/application.ts:146-149 (`diagnostics.push`, never pruned), :833 (`publish` copies all diagnostics into every snapshot), :764 (any cleanup diagnostic makes the final stop `failed`).
- Proof: `bun diagLeak2.ts open-throws 250 4` and `bun diagLeak2.ts close-throws 250 4` (an execution-lifetime `resourceService` whose `open` throws, or whose `close` throws):
  ```
  open-throws  runs=250  errors=250  retained=250  usPerRun=1437
  open-throws  runs=1000 errors=1000 retained=1000 usPerRun=19838
  close-throws runs=250  errors=250  retained=250  usPerRun=2628
  close-throws runs=1000 errors=1000 retained=1000 heapMB=7.4 usPerRun=43322
  stop successful= false
  ```
  (an earlier run with 2000-run batches reached 176 ms per run after 4000 failures). Healthy control `bun diagLeak2.ts healthy 5000 5`: 25,000 runs, errors=0, retained=0, heap flat 1.6-1.7 MB, ~50 us per run.
- Impact: an adapter that throws instead of returning an outcome (any app `scope.acquire`/`resourceService` resource, a Redis or HTTP client wrapper, a pool whose release fails during a DB restart) leaves one permanent entry per request. After a few minutes of a dependency outage every request on the node costs tens of milliseconds more, permanently, even after the dependency recovers; only a restart clears it, and that restart reports an unclean stop.
- Simplest fix: cap and aggregate diagnostics (counter per code plus a bounded ring of recent errors); keep unknown execution-owned resources in a separate bounded "quarantined obligations" list that does not participate in per-execution scans; expose a metric for it. Pin with a test that 10k failing executions keep per-run cost flat. Not breaking (snapshot `errors` becomes bounded; document in UPGRADING).
- Effort: M

### OPS-04 Redis cache is capped at 100 entries by default (10,000 max) in one hash slot, caps concurrent fills cluster-wide, and every forget/tag flush scans and decodes all entries
- Severity: high   Category: performance (design gap)
- Evidence: src/bootstrap/cacheStoreOptions.ts:10,35 (`DEFAULT_MAX_ENTRIES = 100` for the app-wide cache); src/core/cache/redisCacheStore.ts:36-38 (`maxEntries` 1..10,000), :151-154 (five keys sharing one `{slot}`), :247-250 (local fill cap = maxEntries); src/core/cache/redisCacheScript.ts:173-175 (claim: `HKEYS` of all metadata, `active >= capacity` -> wait), :148-151 (`invalidate`, `prefix` and `tags` ops: `ZRANGE KEYS[3] 0 -1`, `HGET` and `cjson.decode` of every entry including its payload), :195 (waiters poll every 25 ms); model writes enqueue a tag flush (src/bootstrap/listeners/invalidateCacheOnModelWrite.ts:76-80 -> src/core/jobs/invalidateCacheTagsJob.ts:33). docs/REDIS-CACHE.md:74,82 declare the bounds.
- Proof:
  `bun cacheFill2.ts` (env exactly as generated: CACHE_DRIVER=redis, no CACHE_MAX_ENTRIES):
  `300 distinct misses, 200ms loader: wall=667ms peakConcurrentLoaders=100 cachedAfter=100`
  `bun cacheInvalidate.ts 1024` (1 KB values, time per call):
  ```
  entries=100   get=0.28ms forget=1.05ms
  entries=1000  get=0.21ms forget=7.40ms
  entries=10000 get=0.25ms forget=75.53ms
  ```
  `forget('missing-key')` blocks the single-threaded Redis for 75 ms at the maximum size.
- Impact: with defaults the whole application (all replicas, all tenants) shares a 100-entry cache and at most 100 concurrent misses; the rest poll Redis every 25 ms. At the 10k ceiling, each model write (automatic invalidation) and each `forget` stalls Redis for tens of milliseconds, delaying every other Redis user (queue, sessions, rate limits, scheduler leases). Redis Cluster cannot spread the cache because everything is in one slot. Mid-size apps need 10^5-10^7 entries.
- Simplest fix: store each entry under its own key (namespace + hash tag per entry or per tenant), keep tag/prefix generations as small counters checked on read (versioned keys), so forget is O(1) and tag flush is O(1) (bump generation); drop the global capacity and lease-count scan; rely on Redis `maxmemory-policy` for eviction. Raise the default or remove `CACHE_MAX_ENTRIES` for Redis. Breaking for the stored layout: move the namespace to `cache:v5:` and note the cold-cache upgrade.
- Effort: L

### OPS-05 Storage keys are not normalised: `..` escapes tenant prefixes on both drivers and the bucket on S3; drivers disagree on the same key
- Severity: high   Category: security
- Evidence: src/core/storage/storage.ts:195-269 (S3 driver only strips leading `/`, passes the key to Bun's `S3Client`, which builds a path-style URL that `fetch` normalises); src/core/security/safePath.ts:3-21 (local driver resolves `..` and only checks it stays under the storage root; an absolute-looking `/x` is rejected); src/core/storage/storage.ts:353 (default AWS endpoint is path-style too).
- Proof: `bun s3Keys.ts` and `bun s3Keys2.ts` (fake S3 endpoint records the request path):
  ```
  key="tenants/2/../1/invoice.pdf"  s3: PUT /bucket/tenants/1/invoice.pdf   local: ok (writes tenants/1/invoice.pdf)
  key="/avatars/7.png"              s3: PUT /bucket/avatars/7.png           local: rejected: Path escapes the storage root.
  key="../outside.txt"              s3: PUT /outside.txt                    local: rejected
  get('avatars/../../billing-exports/2026/all-customers.csv') -> GET /billing-exports/2026/all-customers.csv (returned the bytes)
  delete('../billing-exports/2026/all-customers.csv')         -> DELETE /billing-exports/2026/all-customers.csv
  ```
- Impact: any key built from user input (`tenants/${id}/${filename}`, `avatars/${name}`) lets a user read, overwrite or delete another tenant's objects, and on S3 any object in any other bucket the credentials can reach. Code that works locally can behave differently in production because the drivers disagree (Liskov violation).
- Simplest fix: one shared key validator used by every driver: reject empty segments, `.`/`..`, backslashes, control characters and leading `/`; return the canonical key; add a `tenantPrefix` helper. Breaking only for keys that relied on normalisation; document in UPGRADING.
- Effort: S

### OPS-06 SMTP driver has no STARTTLS: default settings send credentials in cleartext, and STARTTLS-only servers reject every message
- Severity: high   Category: security
- Evidence: src/core/mail/mailer.ts:62-77 (defaults `MAIL_PORT=587`, `MAIL_SECURE=false`), :278-291 (plain `Bun.connect` unless `secure`), :393-401 (`AUTH LOGIN` with base64 username/password right after EHLO); no STARTTLS anywhere in src (`grep -rn STARTTLS src` is empty).
- Proof: `bun smtpPlain.ts` (fake SMTP server on 127.0.0.1):
  ```
  server requires STARTTLS=false secure=false -> sent; credentials seen on the wire: ["apikey","S3cr3t-Pa55"]
  server requires STARTTLS=true  secure=false -> failed: Unexpected SMTP response code: 530
  ```
- Impact: with the documented defaults, SMTP passwords/API keys cross the network in cleartext to relays that accept AUTH without TLS; providers that enforce STARTTLS on 587 (SES, SendGrid, Gmail, Office 365) cannot be used without switching to implicit TLS on 465, which not all offer. Password reset and verification mail fails at the first send in production.
- Simplest fix: implement STARTTLS (upgrade the Bun socket with `socket.upgradeTLS` after the 220 to STARTTLS) and require TLS before AUTH unless `MAIL_ALLOW_INSECURE_AUTH=true` in non-production; default `MAIL_SECURE` by port (465 implicit, 587 STARTTLS). Not breaking for working configs.
- Effort: M

### OPS-07 One client disconnect during HTTP drain fails the whole shutdown: telemetry is not flushed and no infrastructure is closed
- Severity: high   Category: bug
- Evidence: src/bootstrap/web/server.ts:259-273 (counts any request aborted during shutdown), :493-503 (drain hook throws when the count is non-zero), src/core/runtime/resourceJournal.ts:578-583 (failed drain sets `unsafe`), src/core/runtime/application.ts:759-761 (`if (!unsafe) await this.journal.flushAndClose(context)`), src/core/lifecycle/gracefulShutdown.ts:177-183 (exit 1).
- Proof: `bun shutdownAbort.ts` (application with a tracing resource that has flush/close, a DB-pool resource, and the HTTP transport; a 300 ms request; the client aborts 20 ms after `stop()`):
  ```
  client: AbortError
  stop successful: false timedOut: false
  cleanup hooks that ran: (none)
  errors: [ "RESOURCE_CLEANUP_FAILED: 1 admitted HTTP request(s) aborted during shutdown; response completion is unconfirmed." ]
  ```
  Control `bun shutdownControl.ts` (no abort): `stop successful: true`, hooks `[ "tracing.flush", "db.close", "tracing.close" ]`.
- Impact: in every rolling deploy, load balancers and clients routinely close connections while a pod drains; each such deploy loses the last batch of traces, leaves pools and Redis clients unclosed, and exits 1 (alert noise, misleading "unclean shutdown" signals). The handler itself had completed, so nothing was actually unsafe.
- Simplest fix: treat a client abort as information, not a drain failure: wait for the handler promise (already tracked in `active`), log the count, and let flush/close proceed. Keep `unsafe` for real stop/drain failures. Add a regression test with an aborting client. Not breaking.
- Effort: S

### OPS-08 In-memory API throttle fails closed after 10,000 identities per window: every new client gets 503
- Severity: high   Category: security (availability)
- Evidence: src/core/runtime/boundedThrottleStore.ts:30 (`maxBuckets` default 10,000), :76-81 (returns `null` when full, never evicts live buckets), src/core/http/memoryThrottleMiddleware.ts:61-63 (`null` -> `throttleUnavailableResponse()`), src/bootstrap/httpKernel.ts:319-331 (used for every API route whenever `REDIS_URL` is empty, i.e. array cache and sync/async queue setups).
- Proof: `bun throttleSaturation.ts` (10,050 distinct `x-forwarded-for` clients, one request each, one minute window, `trustForwardedFor: true`):
  `10,050 distinct clients, one request each, within one minute: {"200":10000,"503":50}`
- Impact: a single-node deployment without Redis serving more than 10k distinct clients a minute starts refusing all newcomers; an attacker with an IPv6 /64 (2^64 addresses) or spoofed forwarded headers fills the table in seconds and locks every new user out for the window. Login throttle and SCIM throttle use the same store.
- Simplest fix: on saturation evict the oldest buckets (they are insertion ordered) or fall back to a coarser key (IPv6 /64, then a shared overflow bucket with its own limit) instead of rejecting; size the table from config; warn at boot when production runs without Redis. Not breaking.
- Effort: S

### OPS-09 Production guard accepts log mail, sync queue and array cache
- Severity: medium   Category: DX / bug
- Evidence: src/core/mail/mailer.ts:486 (`MAIL_DRIVER ?? 'log'`), src/bootstrap/config.ts:45-47 (sync queue, array cache defaults), src/bootstrap/cacheStoreOptions.ts:27, src/bootstrap/secretsGuard.ts:392-418 (`assertProductionSecrets` checks secrets, dev headers, APP_URL, CORS, SAML, but no driver choices); generated auth wires `new Mailer(createMailDriver(env))` (packages/strata-starter/src/renderAuth.ts:305).
- Proof: `bun prodDefaults.ts` (APP_ENV=production, no driver variables):
  `production guard passed with: {"mail":"LogMailDriver","queue":"sync","cache":"array"}`
- Impact: a production deploy missing one variable silently prints password-reset and verification emails (redacted) to stdout and reports success; jobs run inline in requests; each replica has its own cache so invalidations on one replica leave stale data on the others.
- Simplest fix: in production require explicit `MAIL_DRIVER`, `QUEUE_DRIVER`, `CACHE_DRIVER`; reject `MAIL_DRIVER=log` unless `MAIL_ALLOW_LOG_IN_PRODUCTION=true`; warn for array cache when more than one replica is expected. Breaking for deployments relying on defaults (UPGRADING entry).
- Effort: S

### OPS-10 Health/readiness probes have no deadline, share the request pool, open a Redis connection per call, and readiness does not fail before the listener closes
- Severity: medium   Category: bug / ops
- Evidence: src/bootstrap/health.ts:31-45 (`SELECT 1` through `invoke` with no timeout), :47-64 (new `RedisClient` per probe), :19-29 (probes `REDIS_URL` even when no driver uses Redis), :166-179 (`/ready` ignores shutdown state); src/bootstrap/web/server.ts:485-490 (stop phase calls `server.stop(false)` immediately, no readiness-fail grace period).
- Proof: `bun healthBusy.ts` (pool max 2, both connections in 6 s transactions, application otherwise healthy):
  ```
  idle pool: /ready 200 in 15ms
  busy pool (app healthy, just loaded): /ready 200 in 5812ms (kubelet default probe timeout is 1000ms)
  ```
- Impact: under load the readiness probe times out and orchestrators pull healthy pods out of rotation, which concentrates load on the rest (cascade). Public `/health` costs a DB query and a fresh Redis TCP connection per hit. On SIGTERM the listener closes before endpoints are updated, so in-flight routing gets connection refused for the propagation window.
- Simplest fix: probe with a short deadline (default 1 s) on a dedicated single connection or `pool.execute` with a timeout; reuse one Redis client; check only dependencies the configured drivers use; add a `stop` sub-phase that flips readiness to 503 and waits `SHUTDOWN_READINESS_DELAY_MS` before `server.stop`. Not breaking.
- Effort: S

### OPS-11 Shutdown budget is not wired: the application owner always uses 30 s; SHUTDOWN_TIMEOUT_MS only moves the signal coordinator and is read from process.env
- Severity: medium   Category: bug / DX
- Evidence: src/core/runtime/applicationDefinition.ts:20-21 (default 30_000), :152; src/bootstrap/application.ts:106-126 (`BootstrapOptions` has no shutdown option), :702-768 (definition passes only config/providers/transports); src/core/lifecycle/gracefulShutdown.ts:13-23 (`process.env.SHUTDOWN_TIMEOUT_MS`, not the boot environment); src/bootstrap/application.ts:834, packages/strata-cli/src/queueWorker.ts:14, outboxWorker.ts:28, schedule.ts:26 (coordinators built without options); packages/strata-starter/src/renderEnvironment.ts:64-65 (generated `.env` calls SHUTDOWN_TIMEOUT_MS the "total graceful shutdown budget").
- Proof: by reading the path above: with `SHUTDOWN_TIMEOUT_MS=120000` the coordinator waits 120 s, but `application.stop()` aborts cleanup at 30 s (application.ts:706-713 sets `timedOut` and aborts `cleanupCancellation`), so a 45 s job or request is cancelled and the process exits 1. With both at 30 s, the coordinator's timer (started first) fires first.
- Impact: operators who raise the budget for long jobs or slow drains get cut-off work, redelivered jobs and unclean exits; the documented knob does not do what it says. Environments passed via `bootstrapApp({ environment })` are ignored for this value.
- Simplest fix: read `SHUTDOWN_TIMEOUT_MS` once in `bootstrapApp` from the frozen env, pass it as `shutdownTimeoutMs`, and give the coordinator a slightly larger budget derived from the same value (or let the coordinator take the application's). Not breaking.
- Effort: S

### OPS-12 Logs are not correlated: errors carry no request, trace, tenant or route; workers log plain text; caller fields override level/message
- Severity: medium   Category: observability
- Evidence: src/core/logging/logger.ts:11-28 (no level filter, `...context` spread after `level`/`message`, `JSON.stringify` loses Error fields), src/core/http/webErrorResponse.ts:71-81 (500 log: status, message, stack only), src/core/logging/requestLoggingMiddleware.ts:34-41 (request line: requestId but no traceId/route/tenant/user), src/core/http/requestMetaContext.ts:40-48 (client `x-request-id` trusted verbatim, no length/charset check); plain `console.error` in src/core/queue/index.ts:105, resilientQueue.ts:66, redisQueue.ts:418,439, redisStreamsWorker.ts:285,324, jobRunner.ts:108-156; docs/TRACING.md:39 claims `runWithTraceContext` "supplies framework log correlation".
- Proof: `bun logCorrelation.ts` (request inside a trace context with `x-request-id: req-123`, handler throws):
  ```
  {"level":"error","channel":"app","message":"Unhandled request error",...,"status":500,"error":"boom: ...","stack":"..."}
  {"level":"info","channel":"app","message":"HTTP request completed",...,"requestId":"req-123","method":"GET","path":"/api/orders","status":500,...}
  {"level":"error","channel":"app","message":"spoofed",...,"err":{}}
  ```
  (the last line was `appLogger.info('order placed', { level: 'error', message: 'spoofed', err: new Error(...) })`).
- Impact: an operator cannot join a 500 to its request, trace, tenant or job; job failures (`[QueueWorker] Job failed: <error>`) have no job name, id, attempt or tenant; debug output cannot be turned off; a client can choose or spoof correlation ids.
- Simplest fix: make the logger read request id, trace/span id, tenant id and job metadata from the existing async stores on every write; put fixed fields last; serialise Error (name, message, stack, code, cause); add `LOG_LEVEL`; route queue/outbox/scheduler messages through the logger with job fields; validate inbound `x-request-id` (<=128 chars, `[\w.-]`) or generate one. Not breaking (log shape grows).
- Effort: M

### OPS-13 No trace or metrics continuity beyond HTTP: context is not carried into queue jobs or outbox deliveries, and workers have no health or metrics endpoint
- Severity: medium   Category: observability (design gap)
- Evidence: `grep -rn "traceparent\|propagator\|currentTraceId" src --include=*.ts` finds only src/core/tracing and the public export; job envelopes carry `{ jobName, attempt }` metadata only (src/core/queue/queueServices.ts:226-233); docs/TRACING.md:39 ("No automatic SQL, queue, scheduler or outbound-fetch spans"); src/core/metrics/prometheus.ts:1-198 (only HTTP counters/histograms; no job duration, failure, outbox delivery or cache hit metrics); docs/PRODUCTION.md:114 ("Idle polling is normal and is not evidence of dependency health"); queue/outbox CLI entrypoints start no HTTP listener (packages/strata-cli/src/queueWorker.ts, outboxWorker.ts).
- Proof: by reading the paths above.
- Impact: a request that enqueues work produces a trace that ends at the HTTP response; the job, its DB work and the outbox delivery are separate, uncorrelated (or untraced) events. There is no per-job-name throughput/latency/failure metric and no way for an orchestrator to detect a wedged worker.
- Simplest fix: inject W3C `traceparent` into the job envelope and outbox row at dispatch/publish, start a CONSUMER span around job and delivery execution; add `strata_jobs_total{job,outcome}` and a duration histogram, outbox delivery counters, cache hit/miss counters; give workers an optional `/health` + `/metrics` listener (or a heartbeat file) that reflects the last successful poll. Stored-format change for queue messages and outbox rows: add a legacy fixture (CLAUDE.md item 3).
- Effort: L

### OPS-14 Configuration is not validated once: about 130 variables read ad hoc in 40 files, silent fallbacks, errors without variable names, some raised after migrations ran
- Severity: medium   Category: DX
- Evidence: `grep -rhoE "(env|environment|source|process\.env|...)\??\.[A-Z][A-Z0-9_]{2,}" src/core src/bootstrap` -> 130 distinct names in 40 files; src/bootstrap/providers/config.ts:48-55 (`Number(RATE_LIMIT_PER_MINUTE)` with fallback to 120, negative accepted); src/bootstrap/env.ts:9-121 (`appEnvSchema` is only used by the legacy `createConfigProvider` at providers/config.ts:73, never by `defineApp`, and declares defaults that the runtime does not use, e.g. `CORS_ALLOWED_ORIGINS: '*'`, `APP_DEBUG: 'true'`); error texts such as "Unsupported tracing sampler." (src/core/tracing/otel.ts:137), "Unknown cache driver.", "Unknown storage driver.", "Unknown mail driver.", "Unsupported FRONTEND_MODE." name neither the variable nor the allowed values; ordering: src/bootstrap/application.ts:395 runs `migrate(env)` before `handle.start()` (:772), and tracing/view/CORS provider config is created inside start (application.ts:609-625 -> application/services.ts:213 -> src/core/tracing/otel.ts:131-138); ~50 functions default to `process.env` (e.g. gracefulShutdown.ts:14, scheduler/schedule.ts:117,155, health.ts:21,107).
- Proof: `bun configProbe.ts`:
  ```
  RATE_LIMIT_PER_MINUTE=-5             -> -5
  RATE_LIMIT_PER_MINUTE=12O (letter O) -> 120
  TRUST_FORWARDED_FOR=1                -> false
  MAX_REQUEST_BODY_BYTES=10mb          -> 1048576
  QUEUE_DRIVER=Redis                   -> throws Unknown queue driver.
  ```
- Impact: typos and unit mistakes run with defaults nobody chose; errors surface one at a time, sometimes after a migration or pool opening; the unused schema misleads readers; ambient `process.env` defaults defeat the `environment` boot option.
- Simplest fix: one typed config schema per subsystem composed into a single `resolveAppConfig(env)` called at the top of `bootstrapApp`, collecting all errors (`VAR=value: expected one of ...`) before any side effect; pass the frozen result down; delete `appEnvSchema` and the `process.env` default parameters in framework code. Breaking for apps that relied on silent fallbacks.
- Effort: M

### OPS-15 Two application models run side by side: duplicated containers, provider contracts, config stores, wiring paths and phase engines
- Severity: medium   Category: SOLID / simplicity
- Evidence:
  - Two DI systems: the core service graph (`scope.resolve`) and the legacy `ServiceContainer` + mutable `dependencies` bag + `ConfigStore` (src/bootstrap/context.ts:72-80); `defineApp` resolves graph services and re-registers them into the legacy container (src/bootstrap/application.ts:609-686, application/services.ts:203-236).
  - Two provider contracts: `ProviderDefinition` setup/boot vs `ServiceProvider` register/boot, the latter wrapped as one provider (src/bootstrap/context.ts:156-180).
  - Two `createConfigProvider`s with different keys and values (src/bootstrap/providers/config.ts:68 vs application/services.ts:280); the defineApp one writes `cache.ttlMs=3600000`, `cache.maxEntries=100`, `queue.driver` regardless of env (services.ts:309-313) and nothing reads them (`config.get` is used only for `app.debug`, csrf origin, redis url, http policy).
  - Three wirings each for cache (providers/cache.ts, providers/cacheProvider.ts, application/services.ts:166-174), storage (providers/storage.ts `CORE_STORAGE_TOKEN`, `createStorageProvider`, services.ts:114 `starter.storage`) and queue (providers/queue.ts, services.ts:175-186); defineApp never registers `CORE_STORAGE_TOKEN` or `CORE_MAIL_TOKEN` (`grep` finds them only in providers/storage.ts and providers/mail.ts) although docs/STORAGE.md:6 says `CORE_STORAGE_TOKEN` exposes storage.
  - Four phase engines: `LifecycleCoordinator` (gracefulShutdown.ts), the application journal (resourceJournal.ts), bootstrap provider cleanup phases (context.ts:83-118) and the web server hook adapter (web/server.ts:556-626); each CLI entrypoint hand-registers its own phase choreography (queueWorker.ts, outboxWorker.ts, schedule.ts).
  - `bootstrapApp` is one ~550-line function (application.ts:267-806) doing env merge, secrets, config, auth, migrations, discovery, outbox, queue, metrics, routes and HTTP.
- Proof: by reading the locations above.
- Impact: contributors and app authors must learn both models; behaviour differs by path (tokens registered in one and not the other, config keys with wrong values); every lifecycle change has to be made in four places; the owner runtime alone is ~2,600 lines (application.ts, resourceJournal.ts, executionTasks.ts, executionContext.ts, serviceGraph.ts) and carries OPS-02/OPS-03.
- Simplest fix: make the service graph the only container: convert core providers to `defineProvider` declarations, delete `ServiceContainer`/`ConfigStore`/`dependencies` and the legacy `ServiceProvider` adapter, register framework capabilities under the `CORE_*` tokens once, let CLI commands call `application.stop()` instead of building coordinators, and split `bootstrapApp` into config, persistence, queue, HTTP assembly functions. Breaking (7.0 is the place for it).
- Effort: L

### OPS-16 Notifications: channels run sequentially without per-channel idempotency, so a retry resends earlier channels; mail and notifications are not container services
- Severity: medium   Category: bug / DX
- Evidence: src/core/notifications/dispatcher.ts:50-69 (validate, then `for` each channel `await channel.send`; any failure rejects the whole send), :87-104 (no `signal` passed to the mailer although `MailMessage.signal` exists); no queued-notification API; `createNotificationDispatcher` and `createMailBindings` have no caller in src, starter or CLI.
- Proof: `bun notifyRetry.ts` (channels mail + sms, sms provider down, job retried 3 times as with QUEUE_MAX_ATTEMPTS=3):
  `after 3 job attempts: emails sent=3, sms attempts=3`
- Impact: a flaky secondary channel duplicates customer emails on every retry; sends cannot be cancelled by request or job deadlines; apps must hand-wire the dispatcher and mailer.
- Simplest fix: dispatch each channel as its own job (idempotency key = notification id + channel), or record per-channel delivery and skip delivered channels on retry; pass the execution signal; register `CORE_MAIL_TOKEN` and a notification dispatcher in `defineApp`. Not breaking.
- Effort: M

### OPS-17 Audit export: no writer API, throughput capped at one batch per minute, per-row acknowledgement
- Severity: medium   Category: performance / DX
- Evidence: src/bootstrap/schedule.ts:44-57 (one `audit-export` run per minute), src/core/audit/exportAuditLogs.ts:23-29 (`SIEM_EXPORT_BATCH_SIZE` default 100, any finite number accepted, `0` exports nothing), :57 (one batch per run), src/core/audit/exportStore.ts:40-49 (one `UPDATE` per row); nothing in src or the starter writes `audit_log` (only migrations 0011/0016/0018 and the exporter touch it); docs/INTEGRATIONS.md:54 names the task `export-audit-logs`, the code names it `audit-export`.
- Proof: by reading the paths above: maximum export rate is 100 rows/minute = 144,000/day; an app producing more falls behind without bound.
- Impact: SIEM integration silently lags for any busy app; operators have no API to write conforming rows (checksum, trace_id) and must reverse-engineer the schema.
- Simplest fix: loop batches until empty or a time budget is used; acknowledge with one `UPDATE ... WHERE id IN (...)`; validate batch size; add `audit.record(event)` that fills tenant, user, trace id and checksum; fix the doc name. Not breaking.
- Effort: S

### OPS-18 Storage contract has no cancellation, deadline, existence check or temporary URLs; S3 calls are unbounded
- Severity: medium   Category: DX / performance
- Evidence: src/core/storage/storage.ts:11-15 (`put/get/delete` only), :195-269 (S3 calls without timeout or signal; `get` buffers the whole object with `arrayBuffer()`); docs/STORAGE.md:6-36.
- Proof: by reading.
- Impact: a slow or hung object store holds request executions until the client gives up (and feeds OPS-02); apps need presigned URLs, `exists`, `size`, `copy`, `list` for ordinary upload/download flows and must drop to raw `S3Client`, bypassing the framework's key checks (OPS-05).
- Simplest fix: add an optional `{ signal }` argument to every operation (default from the execution context), a configurable per-operation timeout, and `exists`, `temporaryUrl(key, ttl)` on both drivers. Additive.
- Effort: M

### OPS-19 Discovery cannot be bundled from `defineApp`; `discoverModels` behaves differently from the other discoverers
- Severity: low   Category: DX / simplicity
- Evidence: src/bootstrap/application.ts:398-404 and application/services.ts:243 (modules, listeners and jobs always scanned from fixed directories; `AppDefinition` has no manifest option although the discoverers accept one); src/bootstrap/discoverModels.ts:13-60 (own walker: imports `.test.ts`/`.spec.ts`, throws on a missing directory, locale-dependent sort), unused by src/starter/CLI.
- Proof: `bun discoverModelsProbe.ts`: `SIDE EFFECT: test file imported by model discovery`, `listeners in missing dir: 0`, `models in missing dir: throws ENOENT`. Startup cost is not the problem: `bun discoveryCost.ts` with 400 modules + 400 jobs + 400 listeners: total discovery 192-243 ms.
- Impact: generated apps cannot be built into a single bundle or `bun build --compile` executable; one discoverer imports test files with side effects.
- Simplest fix: accept `modules`, `jobs`, `listeners` manifests in `AppDefinition` and have the starter generate them; delete `discoverModels` or route it through `infrastructureFiles`. Not breaking.
- Effort: S

### OPS-20 Hidden process-global state in production paths
- Severity: low   Category: SOLID
- Evidence: src/core/metrics/prometheus.ts:193 (`prometheusRegistry` shared by every application in the process), src/core/logging/logger.ts:48 (`appLogger`), src/core/scheduler/schedule.ts:84 (`appSchedule` default argument), src/core/runtime/asyncContextStore.ts:3-18 (stores on `globalThis` via `Symbol.for`), src/core/testingState.ts (mutable test seams consulted by production code: DNS lookup override in src/core/security/safeUrl.ts, throttle generation check on every request in src/core/http/memoryThrottleMiddleware.ts:38-41, SAML loader).
- Proof: by reading.
- Impact: two applications in one process (tests, embedded admin app, multi-app workers) share metrics and the default schedule; a test seam can change SSRF DNS resolution process-wide.
- Simplest fix: make registry, logger and schedule application-owned services; move test seams behind injected options. Breaking for direct imports of the globals.
- Effort: M

### OPS-21 Lifecycle papercuts: repeated signals are ignored; framework schedule runs useless tasks every minute
- Severity: low   Category: DX
- Evidence: src/core/lifecycle/gracefulShutdown.ts:173-177 (`if (exiting) return;` so a second SIGINT/SIGTERM cannot force exit); src/bootstrap/schedule.ts:35-57 (`heartbeat` logs at debug every minute, and with no level filter it is always printed; `audit-export` runs, takes a lease and opens an execution every minute even when `FEATURE_SIEM_EXPORT` is off).
- Proof: by reading.
- Impact: developers must SIGKILL a stuck shutdown; production logs get a line per minute per scheduler and Redis gets two lease keys per minute retained 7 days.
- Simplest fix: second signal triggers `force` and `process.exit(1)`; register `audit-export` only when enabled; drop the heartbeat task.
- Effort: S

### OPS-22 Dead or duplicate service API surface
- Severity: low   Category: simplicity
- Evidence: src/core/admin/* (`AdminResourceRegistry` exported, no consumer); src/core/events/eventBusClass.ts:11-73 (`on`/`listen`, `emit`/`dispatch` aliases; "transactional" listeners are a second map unrelated to transactions; a failing listener stops later ones); `createCacheBindings`, `createMailBindings`, `exportPendingAuditLogs`, `appSchedule`, `discoverModels` exported with no caller in src, starter or CLI.
- Proof: `grep` of each symbol across src, packages/strata-starter/src, packages/strata-cli/src (only definitions and public-api re-exports).
- Impact: larger API and package surface to document, test (100% coverage gate) and keep compatible, with no user.
- Simplest fix: remove or fold into the single wiring path from OPS-15; keep one event API (`listen`/`dispatch`), isolate listener failures. Breaking (UPGRADING entries).
- Effort: S

---

## Checked and sound
- Happy-path memory: 25,000 sequential executions with one execution resource: heap flat at 1.6-1.7 MB, ~50 us/run, clean stop (`diagLeak2.ts healthy`). 20,000 HTTP requests at concurrency 100 through `webServerResource` + `application.run`: heap flat 2.5 MB, RSS 56-63 MB (`httpHeap.ts`). Async context stores are fixed per process; no per-request or per-tenant map grows in the paths exercised.
- Shutdown order when nothing fails: transports stop first, drain before flush, flush before close, reverse acquisition order (`shutdownControl.ts`). Async queue drains before close; HTTP admission returns 503 during stop.
- Startup discovery cost is small (about 0.2 ms per file for 1,200 files).
- HTTP metrics cardinality is bounded (route template labels, normalised method/status, 4,096 series plus overflow); `/metrics` requires `METRICS_TOKEN` in production.
- Production secrets guard: placeholder secrets, dev headers, public APP_URL, CORS wildcard, SAML signing, RLS role checks.
- Local storage rejects absolute paths, NUL bytes and escapes from the storage root; streaming read/write paths cancel sources correctly.
- SMTP message building rejects header injection, bounds replies and has a deadline plus abort support; the log mail driver redacts URLs and tokens.
- Image transforms enforce byte and pixel limits before decoding and bound the output.
- Scheduler leases renew, fence on loss and release on failure (QP-04 already in the ledger).
- Redis cache avoids KEYS/SCAN and fences stale fills (tag semantics out of scope).

## Not checked
- A full `defineApp` boot of a generated app end to end (findings on it are by reading).
- Real S3/MinIO/R2 behaviour (fake endpoint; Bun's client is path-style by default, so the AWS default endpoint should behave the same, subject to IAM).
- Real SMTP providers, Redis Cluster, multi-replica cache behaviour under production load.
