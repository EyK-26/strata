# Performance audit (area `perf`)

Repository `/home/user/strata` at HEAD `fd925219`, read-only. Packages were built in a detached
worktree and the compiled `dist` copied to `$A/node_modules/@getstrata/{core,bootstrap}` so that
benchmarks import the published shape, not the repository path aliases.

- `$A` = `/tmp/claude-0/s/584444167283/scratchpad/audit/perf` (all scripts, logs and profiles).
- Hardware: `nproc` = 4 (Intel Xeon @ 2.10GHz, KVM guest), `free -m` total 16087 MB, no swap.
- Runtime: Bun 1.4.4 (`.bun-version` asks for 1.4.5). The shell exports `BUN_OPTIONS=--smol`;
  every benchmark ran with `BUN_OPTIONS=` (empty) to match production defaults.
- Method: every number is the median of at least 3 runs with `[min..max]`, unless marked
  "single run". Other auditors were running at the same time (load average 0.3 to 4.1);
  spreads wider than 20% are flagged "noisy". HTTP load: closed loop with Bun `fetch`, 2 s
  warm-up + 8 s measurement, 64 connections unless stated (`$A/http/load.ts`, `$A/http/run.ts`).
- Services: Postgres database `audit_perf` (tables `parents`, `children` with an index on
  `parent_id`), shared Redis on 6379 under `strata:audit:perf:*`, and a private Redis on port
  6390 for tests that needed `MONITOR`, `INFO commandstats` or `FLUSHDB`.
- Fix experiments (PERF-01, PERF-02) patched only my own copy of the compiled package under
  `$A/patched/node_modules`, never the repository.

Ranked by severity.

### PERF-01 Resource journal pruning is quadratic: `createMany(10000)` never finishes and per-execution cost grows with concurrency
- Severity: critical   Category: performance
- Evidence: src/core/runtime/resourceJournal.ts:603-623 (`pruneGroups`: `while (changed)` over every task key; for each sealed key `groupResources()` copies and filters every live resource at :500-502 and `[...this.definitions.values()].some(item => item.requires.includes(key))` scans every definition), called after every group finalization at :273; src/core/database/relations/hasMany.ts:239 (`createMany` = `Promise.all(records.map(a => plan.create(a)))`, so N creates are N concurrent executions). Related: OPS-02 (same root cause, measured through concurrent transactions).
- Proof:
  `bun $A/orm/createMany.ts 250,500,1000,2000` (Postgres, one parent, 3 reps):
  ```
  createMany(250)   median=429ms     per-row=1.7ms
  createMany(500)   median=1227ms    per-row=2.5ms
  createMany(1000)  median=5686ms    per-row=5.7ms
  createMany(2000)  median=20791ms   per-row=10.4ms
  createMany(10000) killed after >8 min at 97% CPU, no INSERT issued yet
  ```
  `bun --cpu-prof` at N=1500: `pruneGroups` 94.6% inclusive.
  `bun $A/runtime/invokeScale.ts` (K concurrent empty `boot.invoke`, 3 reps):
  ```
  in-flight=  100  per-invoke=92us    burst finish=5ms
  in-flight= 1000  per-invoke=204us   burst finish=144ms
  in-flight= 2000  per-invoke=328us   burst finish=371ms
  in-flight= 4000  per-invoke=392us   burst finish=1520ms
  ```
  Profile at 4000 in flight: `pruneGroups` 76.2% inclusive, `Array.prototype.includes` 45% self.
  Fix experiment on my package copy (`$A/patched`): keep `Map<group, resourceCount>` and
  `Map<key, requiredByCount>` up to date where resources and definitions are added or removed,
  and prune with a worklist that starts at the finalized groups and follows `requires`:
  ```
  createMany(250)   131ms   (was 429ms)
  createMany(1000)  465ms   (was 5686ms)
  createMany(2000)  795ms   (was 20791ms)
  createMany(10000) 4430ms  [4196..4640]   per-row 0.44ms, linear
  in-flight=4000    per-invoke=81us (was 392us), burst finish=113ms (was 1520ms)
  ```
  A first attempt that only precomputed the two sets once per `pruneGroups` call was slower
  (createMany(2000) 39.9 s): the scan over all task keys on every finalization is itself the
  quadratic part, so the prune must be incremental.
- Impact: a bulk `createMany` of a few thousand rows (CSV import, seeding a tenant) pins the
  event loop for tens of seconds to minutes, so every other request on that process stalls; a
  traffic spike that leaves thousands of executions in flight gets slower the more work it has.
  Acceptable for a large app: per-execution bookkeeping constant in the number of other
  executions (under 100 us at 4,000 in flight) and `createMany(10000)` in a few seconds.
- Simplest fix: index resources by group and keep reverse-dependency counts; prune only the
  finalized groups and the providers they released (the experiment above is about 40 lines).
  Make `createMany` sequential or batched inside one execution (see PERF-09). Not breaking. Add a
  test asserting that per-invoke cost at 2,000 in flight stays within 2x of the cost at 10.
- Effort: S

### PERF-02 Per-request kernel overhead: a trivial API route serves about 3% of bare Bun throughput
- Severity: high   Category: performance
- Evidence: src/bootstrap/httpPersistence.ts:103 and :221 (two `application.run` invocations per request: identity metadata, then business); src/core/runtime/application.ts:155 (`changed: () => this.publish()`), :821-840 (`publish()` rebuilds and freezes a full snapshot, including `journal.view()` at resourceJournal.ts:475-498, on every journal change); resourceJournal.ts:454-473 (`flushAndClose` recomputes `blockedGroups()` for each resource), :504-528, :540-548 (`reverseResources` filters and sorts every live resource); src/core/contracts/token.ts:55-93 and src/core/contracts/container.ts:24 (every container `get`/`set`/`resolve` re-validates the token with `getPrototypeOf`/`isFrozen`/`getOwnPropertyDescriptor`). Related: HTTP-16, DBO-09.
- Proof:
  `bun $A/http/run.ts` (`/api/ping` returns `{ok:true}`; quiet machine, load 1.4):
  ```
  bare Bun.serve           rps=108,581 [105,934..111,339]  p50=0.51ms  p99=1.64ms
  Strata, 10 routes        rps=  3,384 [3,259..3,396]      p50=17.9ms  p99=36.1ms
  Strata, logging off      rps=  3,540 [3,341..3,636]      p50=17.3ms  p99=33.8ms
  ```
  One Postgres `SELECT 1` per request: bare Bun + Bun SQL 29,963 rps [29,907..32,196] p50 2.0ms;
  Strata 1,746 [1,721..1,830] p50 35.5ms (17x). Concurrency 1: bare 16,079 rps (noisy,
  11,477..26,724), Strata 1,531 rps p50 0.55ms.
  In-process (`bun $A/runtime/inproc.ts`, 5 reps): bare handler 1.0 us; one empty
  `application.run` 60.5 us [52..70]; full kernel route 280 us [262..313]; each extra no-op
  middleware about 0.25 us. CPU profile of the kernel route (`$A/runtime/kernelProfile.ts`):
  `execute` and its finalizer about 48% inclusive, `Object.freeze` 11.3% self,
  `makeSnapshot`/`publish` 8.7%, `flushAndClose` 8.2%, `assertServiceToken`/`isServiceToken` 8%,
  `blockedGroups` 5.9%, memory throttle key hashing 6.4%, CSRF 5.9%.
  Fix experiment on my package copy (snapshot built lazily on `state` read, valid tokens cached
  in a `WeakSet`): in-process kernel route 156 us vs 215 us original (median of 5 alternating
  runs each, noisy: 149..226 vs 190..259). Over HTTP the gain was within noise (patched 2,858 /
  3,253 rps vs original 2,608 / 3,492 in two alternating triples), so the remaining cost is
  structural: two executions, a container per execution, and journal finalization per request.
- Impact: a node tops out near 3,000 to 3,500 requests per second for endpoints that do no work
  and adds about 15 to 30 ms of queueing at p50 under modest concurrency; DB-backed endpoints
  run at about 6% of what Bun and Postgres deliver. Large apps pay this in instance count.
  Acceptable for a large app: framework overhead of 30 to 50 us per request, at least 20,000
  rps per core for a trivial JSON route and at least 50% of bare throughput for a one-query route.
- Simplest fix: run identity metadata and the business handler in one execution; publish the
  snapshot lazily (dirty flag); validate a token once at registration and cache the result;
  compute the blocked set once per `flushAndClose`; keep per-execution resources in an
  execution-local list rather than the app-wide journal. Not breaking.
- Effort: M

### PERF-03 Every model write enqueues its own cache-invalidation job, and each tag flush scans the whole cache namespace inside Redis
- Severity: high   Category: performance
- Evidence: src/bootstrap/listeners/invalidateCacheOnModelWrite.ts:76-81 (one `queue.dispatch(new InvalidateCacheTagsJob(cache), {tags, scope})` per write); src/bootstrap/cache/modelCacheTags.ts:3-16 (every model gets at least one tag, so every write qualifies); src/core/jobs/invalidateCacheTagsJob.ts (handle = `cache.tags(...).flush()`); src/core/cache/redisCacheScript.ts tag/prefix invalidation branch (`ZRANGE` order key `0 -1`, `cjson.decode` of every entry, `HKEYS` of the metadata hash, all in one Lua script).
- Proof:
  `bun $A/cache/writeAmplification.ts` (QUEUE_DRIVER=redis on private Redis 6390, 1,000
  `create()` calls inside one transaction): 1,000 queued `cache.invalidate-tags` jobs, all with
  payload `{"tags":["notes"],"scope":null}` (3 runs, identical).
  `bun $A/cache/cacheScale.ts 10000|100` (private Redis 6390; fill the cache, then flush one
  tag while another client sends `PING` every ms; 3 runs each):
  ```
  10,000 entries: flush missing tag 79.4ms [75.0..79.6]   max PING latency 78.8ms [74.4..78.9]
                  flush tag 'odd'   86.0ms [71.4..108.3]  max PING latency 85.6ms [71.2..108.0] (noisy)
     100 entries: flush 1.4 to 1.7ms, max PING latency 0.6 to 1.5ms
  ```
- Impact: a bulk import of 10,000 rows produces 10,000 identical jobs; each one, once the cache
  holds its 10,000-entry maximum, blocks the shared Redis for about 80 ms, which is about 13
  minutes of Redis being unavailable to sessions, throttles, queues and every other tenant.
  Acceptable for a large app: one invalidation per tag per transaction, and a tag flush whose
  cost depends on the entries carrying that tag, never on the cache size.
- Simplest fix: collect tags per transaction or execution and dispatch one deduplicated job
  after commit; store a tag-to-keys set (or a per-tag version number checked on read) so a flush
  touches only its own keys. Cache layout change: move the cache namespace version.
- Effort: M

### PERF-04 Redis cache: every operation is a 20 to 30 command Lua script, reads are writes, and capacity is 100 entries by default (10,000 at most) for all tenants
- Severity: high   Category: performance
- Evidence: src/core/cache/redisCacheScript.ts (each op runs `TYPE` x5, `HLEN`/`ZCARD` consistency checks, two `ZRANGEBYSCORE` expiry sweeps, `HINCRBY _sequence` and `ZADD` to the LRU order even on a read hit, `PEXPIRE` x5; all keys in one `{hash}` slot); src/core/cache/redisCacheStore.ts:35-36 (`maxEntries` must be 1..10000); src/bootstrap/config.ts:39 (`DEFAULT_CACHE_MAX_ENTRIES = 100`); src/core/cache/scopedCacheStore.ts (tenant scopes share the same inner store and entry budget). Related: OPS-04.
- Proof:
  `bun $A/cache/cacheBench.ts` (shared Redis, 3 reps, ops/s):
  ```
                          c=1      c=32
  raw GET + JSON.parse    16,616   157,036
  cache.get                4,349    14,886
  remember (hit)           5,115    13,226
  remember (miss + put)      678     1,298
  tags().remember (hit)    7,015    12,190
  ```
  Private Redis, `INFO commandstats`: 52 to 62 us of Redis CPU per `cache.get` (one EVAL) vs
  0.59 us per raw `GET` (about 100x). `MONITOR` (`$A/cache/monitor.log`): one EVAL per op with
  20 to 30 inner commands; `remember` on a miss is 3 EVALs.
  `bun $A/cache/cacheScale.ts`: with the default 100 entries, 2,000 random reads after 200 puts
  hit 100 of 2,000; at the 10,000 maximum, 1,000 of 2,000 after 20,000 puts;
  `CACHE_MAX_ENTRIES=20000` fails boot with "maxEntries must be between 1 and 10000."
- Impact: one Redis core saturates at about 15,000 to 20,000 cache reads per second across the
  whole fleet, and the single hash slot cannot be spread over a Redis Cluster; with 100 entries
  shared by every tenant and process the hit ratio of a real working set is close to zero.
  Acceptable for a large app: a cache hit costs one `GET` (about 1 us of Redis CPU), capacity
  is bounded by Redis memory (`maxmemory-policy allkeys-lru`), not an application counter.
- Simplest fix: one Redis key per entry with native TTL (`GET`, `SET PX`), tags as sets or
  version counters, eviction left to Redis; keep the Lua path only for `remember` locking. Breaking
  for the stored layout: move the cache namespace version.
- Effort: M

### PERF-05 In-memory API throttle answers 503 to every new client once 10,000 buckets are live (design gap)
- Severity: high   Category: performance
- Evidence: src/core/runtime/boundedThrottleStore.ts:27 (`maxBuckets` default 10,000), :46-85 (`consume` returns `null` when full; comment "callers must fail closed, never evict live buckets"); src/core/http/memoryThrottleMiddleware.ts:51-62 (`null` becomes `throttleUnavailableResponse()`); src/bootstrap/httpKernel.ts:316-334 (used for the `api` group whenever `REDIS_URL` is empty). Related: HTTP-10, OPS-08.
- Proof: `sh $A/http/throttleCliff.sh` (`TRUST_FORWARDED_FOR=true`, 10,100 distinct
  `X-Forwarded-For` addresses, one request each to one API route; 3 runs, identical):
  ```
  200 x 10,000, then 503 "Rate limiting is temporarily unavailable" x 100
  first 503 at client #10,000; a fresh client right after also gets 503
  ```
- Impact: a single-node deployment (the documented setup without Redis) stops serving every
  new visitor for up to one minute whenever 10,000 client/route pairs are seen in a window;
  any botnet or IPv6 scanner can trigger it on purpose. Buckets are per route, so 100 routes x
  100 clients is enough.
  Acceptable for a large app: a bounded store that evicts the oldest buckets (or fails open
  with a metric and a log line), never a blanket 503.
- Simplest fix: on saturation evict the oldest buckets (the store is already insertion
  ordered) and count evictions in metrics; document the limit in docs/PRODUCTION.md. Behaviour
  change, not an API break.
- Effort: S

### PERF-06 Each throttled route opens its own Redis connection, and scaffolded routes count every request twice
- Severity: high   Category: bug
- Evidence: src/bootstrap/httpKernel.ts:295-356 (`group('api')` builds a new throttle on every call), :376 (`wrapApi`), :620, :653, :717-760 (login/register); src/core/http/throttleMiddleware.ts:140-148 (`createRedisThrottleConsumer` lazily creates a `new RedisClient` per throttle instance), :65-80 (key = namespace, prefix and sha256 of tenant, method, route template and identity, so nested throttles on one route share a key); src/bootstrap/buildModuleRoutes.ts (module routes already get `kernel.group('api')`); packages/strata-starter/src/renderWorkTracker.ts:326-342 (scaffolded module handlers wrap with `kernel.wrapApi(...)` again). Related: HTTP-01, HTTP-09.
- Proof: `sh $A/http/redisConns.sh 200` (private Redis 6390, 200 module routes wrapped with
  `wrapApi` as the scaffold does, one request each; 3 runs, identical): Redis clients 1 after
  boot, 202 after the requests, 1 after the server exits; 200 throttle keys, each holding 2.
  `sh $A/http/rateDouble.sh` (`RATE_LIMIT_PER_MINUTE=10`, 12 requests to one route; 3 runs,
  identical):
  ```
  module route only:        10 x 200, then 429   (Redis counter 12)
  module route + wrapApi:    5 x 200, then 429   (Redis counter 17)
  ```
  With the memory driver both styles allowed 10 (each throttle has its own store; single run).
- Impact: an app with 500 routes and 20 processes holds about 10,000 Redis connections for
  throttling alone (default Redis `maxclients` is 10,000); every request pays two `EVAL` round
  trips, and the advertised per-minute limit is silently halved on Redis but not in memory, so
  tests and production disagree.
  Acceptable for a large app: one Redis connection per process for throttling, one counter
  increment per request.
- Simplest fix: build the `api` throttle once per kernel (memoize `group('api')`) and share one
  client; mark a request as throttled in its metadata so nested groups skip the second consume.
  Not breaking.
- Effort: S

### PERF-07 Route compilation is quadratic: 5,000 routes take about 6 s to boot
- Severity: high   Category: performance
- Evidence: src/bootstrap/routeCompiler.ts:233-235 (for every route, `readRouteInventory(source.routes)?.filter((entry) => entry.path === rawPath)` scans the whole inventory again), :13; src/bootstrap/routePlan.ts:14-24 (`composeRouteMaps` compiles the plan again); src/bootstrap/application.ts `buildApplicationRoutes`. Related: HTTP-05.
- Proof: `BENCH_ROUTES=N bun $A/http/server-strata.ts` prints `BOOT_MS` (time from
  `defineApp` to listening); first series median of 3, second series a later rerun of 3:
  ```
  routes   boot (series 1)   boot (rerun)               RSS
     100      73ms                                      61MB
     500     180ms
    1000     433ms            358ms [342..459]          76MB
    2000    1367ms           1199ms [1161..1265]        81MB
    4000    4065ms
    5000    6745ms           5835ms [5674..5885]        109MB
  ```
  Profile at 4,000 routes: `compileRoutePlan` 93% inclusive, `composeRouteMaps` 89.6%,
  `Array.prototype.filter` 79% self. Cold start (spawn to listening, 7 runs): bare Bun 9 ms,
  Strata with 10 routes 248 ms [214..302], 1,000 routes 579 ms.
- Impact: very large apps (admin back offices, multi-module SaaS with 2,000+ routes) wait
  seconds per boot, per test file that boots the app and per autoscaled instance; boot time grows about 3x
  with every doubling of routes beyond 1,000.
  Acceptable for a large app: boot linear in routes, under 200 ms for 5,000 routes.
- Simplest fix: build `Map<path, entries[]>` from each source inventory once and look it up
  per route; compile the plan once and reuse it in `composeRouteMaps`. Not breaking.
- Effort: S

### PERF-08 Model hydration is 12 to 30 times a raw read and 3.2 times its memory: four deep clones per row
- Severity: medium   Category: performance
- Evidence: src/core/database/modelAttributes.ts:14-21 (`snapshotAttributes` = `Object.fromEntries(Object.entries(values).map(... structuredClone(v)))`), called at src/core/database/modelFacade.ts:201 and :206 and src/core/database/model.ts:94-95 for every hydrated row. Related: DBO-07.
- Proof: `bun $A/orm/ormBench.ts select|eager` (Postgres, 3 reps):
  ```
  10k rows    raw Bun SQL 7.7ms [7.7..9.6]   models get() 236ms [207..308]   (30x)
              select() projection 25.2ms     repository findAll() 20.7ms   chunkById(1000) 28.3ms
  100k rows   raw 117ms [71..126] (noisy)    models 1462ms [1459..1671]   (12x)
              projection 141ms               findAll 106.5ms               chunkById 219ms
  retained heap: plain rows 288 B/row, models 916 B/row (identical in 3 runs)
  eager, 1,000 parents x 10 children:  raw 2 queries 13.2ms [12.9..14.7]
                                        with('children') 290ms [271..325]   N+1 loop 862ms
  JSON: raw rows stringify 10.6ms, models serialize 23.4ms (single run)
  ```
  Profile (`$A/orm/hydrateProfile.ts`): `hydrateRows` 90.7% inclusive, `snapshotAttributes`
  73.7%, `structuredClone` 50.4% self, `Object.entries` 15.4%.
- Impact: list pages, exports and eager-loaded API responses spend most of their time cloning
  primitives; a 100k-row export needs 1.5 s and about 90 MB more heap than the rows themselves.
  Acceptable for a large app: hydration within 2 to 3x of the raw read.
- Simplest fix: hydrate from driver rows without cloning (they are fresh objects), clone only
  non-primitive values, and keep `original` as a lazily created copy on first write. Not breaking
  if the frozen and detached invariants stay pinned by tests.
- Effort: M

### PERF-09 No bulk insert: 10,000 model creates take 13.5 s, against 0.14 s for a multi-row INSERT
- Severity: medium   Category: performance
- Evidence: src/core/database/baseRepository.ts (only `create`, `upsert`, `updateWhere`; no `insert`/`insertMany`); src/core/database/relations/hasMany.ts:239 (`createMany` is N concurrent single-row creates, see PERF-01); src/bootstrap/listeners/invalidateCacheOnModelWrite.ts:76-81 (each create also dispatches a job, PERF-03). Related: DBO-20.
- Proof: `bun $A/orm/ormBench.ts insert` (Postgres, 10,000 rows, 3 reps):
  ```
  raw multi-row INSERT (5,000 rows per statement)   138ms [126..176]
  raw single-row INSERT, sequential                 2631ms [2536..2678]
  ORM create() loop                                 13513ms [13025..13833]   1.35ms/row
  ORM create() loop in one transaction              8686ms [8430..9315]
  ```
  Sequential-create profile: execution machinery about 27%, invalidation dispatch and
  `snapshotQueueJobEnvelope` about 8%.
- Impact: imports, tenant provisioning and seeders are 60 to 100 times slower than the database
  allows, and the only built-in batch API (`createMany`) is quadratic.
  Acceptable for a large app: an `insertMany` within 2x of a raw multi-row insert.
- Simplest fix: add `insertMany(records, { chunkSize })` on repositories and models that emits
  chunked multi-row `INSERT ... RETURNING` (respecting the 65,535-parameter limit) and fires one
  write effect per chunk; implement `createMany` on top of it. Additive.
- Effort: M

### PERF-10 Logging is synchronous, unfiltered and per request; a slow stdout reader freezes the server
- Severity: medium   Category: performance
- Evidence: src/core/logging/logger.ts:11-29 (`console.log`/`console.error` of a JSON line, no level threshold: `debug` is always written); src/core/logging/requestLoggingMiddleware.ts (one `info` line per request, no switch or sampling); no `LOG_LEVEL` anywhere in src/core or src/bootstrap. Related: OPS-12 (log content, not cost).
- Proof: `bun $A/http/stall.ts` (server stdout piped to a reader that stops reading): the
  server answered 236 requests and stopped answering at request #237 (2 s client timeout);
  3 runs, identical. Throughput with stdout drained vs logging silenced: 3,384 vs
  3,540 rps (within noise).
- Impact: when a log shipper or container runtime applies back-pressure, the whole process stops
  serving instead of dropping log lines; production cannot turn off debug output or per-request
  access logs, so log volume (and cost) scales with traffic.
  Acceptable for a large app: a level threshold, optional or sampled access logs, and a writer
  that never blocks the event loop (bounded buffer with a dropped-lines counter).
- Simplest fix: add `LOG_LEVEL` (default `info` in production), an access-log toggle and
  sampling rate, and write through `Bun.stdout.writer()` with a bounded buffer. Not breaking.
- Effort: S

### PERF-11 Importing the root package costs about 157 ms and 29 MB, mostly OpenTelemetry loaded even when no exporter is configured
- Severity: medium   Category: performance
- Evidence: src/core/tracing/otel.ts:1-14 (static imports of `OTLPTraceExporter`, `NodeTracerProvider`, `BatchSpanProcessor`, resources); the compiled root bundle imports them at module load (dist index.js around lines 17307-17321 in my build); the exporter is only used when an OTLP endpoint is set.
- Proof: `bun $A/startup/importTime.ts` (fresh process per import, 9 runs, median):
  ```
  node:path                       1.1ms
  @getstrata/core (root)        156.5ms   +29MB RSS
  @getstrata/core/database/model 165ms
  @getstrata/core/http/response  168.5ms
  @getstrata/core/errors/http      3.1ms
  @getstrata/bootstrap           173ms
  @opentelemetry/exporter-trace-otlp-http alone 107.8ms, @opentelemetry/sdk-trace-node 55ms
  ```
  CPU profile of the root import: about 78% of samples inside OpenTelemetry modules (OTLP
  exporter, protobuf serializers, MeterProvider).
- Impact: every process (HTTP, worker, CLI command, test file) pays about 150 ms and 29 MB before
  app code runs; this dominates the 248 ms cold start (bare Bun 9 ms) and slows serverless
  and autoscaling starts and large test suites.
  Acceptable for a large app: root import under 40 ms when tracing export is off.
- Simplest fix: load the OTel SDK and exporter with dynamic `import()` inside the tracing
  setup when an endpoint is configured; keep only `@opentelemetry/api` static. Not breaking.
- Effort: S

### PERF-12 Bundled subpaths duplicate most of the code: 74% of core JS and 82% of bootstrap JS are extra copies
- Severity: medium   Category: performance
- Evidence: scripts/core-shared-subpaths.ts and the per-subpath bundles under `packages/strata-core/dist/entries/` (each bundled subpath inlines its own copy of what it uses); src/core/runtime/asyncContextStore.ts (shared state survives only through `globalThis[Symbol.for(key)]` registries).
- Proof: `bun $A/startup/duplication.ts` on the built packages: core dist 4.6 MB on disk, JS
  2,278 KB in 570 files, of which 1,687 KB are repeated copies (unique code about 547 KB; e.g.
  `redisStreamsWorker` x7, `configSnapshot` x13); bootstrap JS 616 KB with 504 KB repeated
  (`httpKernel` x12, `httpPersistence` x8, `routeCompiler` x6). `bun $A/startup/graph.ts`
  (static import graph of a minimal app): 126 dist files, 1,856 KB loaded, 194 of 369 source
  modules present more than once, 1,137 KB duplicate bytes (`asyncContextStore` x21, `appEnv`
  x17, `appKeyPrefix` x15, `requestMetaContext` x12). Measured once; the build is deterministic.
- Impact: parse and compile time and memory grow with the number of subpaths an app touches;
  module-level state and classes exist in several copies, which is why identity needs global
  registries and a verification script (a source of bugs as the API grows).
  Acceptable for a large app: each source module loaded once.
- Simplest fix: build all entries in one `bun build --splitting` pass so shared modules become
  shared chunks; the identity scripts then only need to check exports. Not breaking for imports.
- Effort: M

### PERF-13 Queue workers process one job at a time with no concurrency option (design gap)
- Severity: medium   Category: performance
- Evidence: src/core/queue/redisQueue.ts:465-497 (run loop awaits `processNext()` serially, :471); src/core/queue/publicQueue.ts:65-94 (`createQueueWorker` passes a timeout, no concurrency setting). Not one of the ledger items: those cover worker correctness and quarantine, not throughput.
- Proof: `bun $A/queue/queueBench.ts` (50,000 no-op jobs, keys under `strata:audit:perf:q*`, 3 reps):
  ```
  enqueue, 16 producers:  lists 119k-127k jobs/s, streams 48k-64k jobs/s
  one worker, no-op job:  lists 2,831 [2,730..2,875]  streams 2,237 [2,218..2,374]
  raw serial LMOVE + LREM baseline: 10,256 [9,340..10,533]
  one worker, 20 ms job:  lists 45 jobs/s, streams 45 jobs/s
  ```
  Worker profile: execution machinery 27.5%, `Object.freeze` 10%, `flushAndClose` 9.9%, token
  checks 7.9% (the same costs as PERF-02).
- Impact: I/O-bound jobs (HTTP calls, mail, webhooks) run at 1/latency per process; 1,000 jobs
  of 200 ms each need 200 s per worker process, so large apps must run many processes and
  connections to use one core. Acceptable: a `concurrency` setting that keeps N jobs in flight.
- Simplest fix: add `concurrency` to the worker options and keep up to N `processNext()` calls
  in flight with a semaphore; leases and quarantine already work per message. Additive.
- Effort: M

### PERF-14 Every cookieless API response mints a CSRF token and sets a cookie
- Severity: low   Category: performance
- Evidence: src/core/http/csrfMiddleware.ts (`appendSetCookie` on responses to requests without the cookie), applied to every route of the `api` group (src/bootstrap/httpKernel.ts:316-356). Related: HTTP-23.
- Proof: `curl -s -D - http://127.0.0.1:$PORT/api/ping` against the benchmark server, twice:
  both responses carry `set-cookie: strata_csrf=...; HttpOnly; SameSite=Lax; Max-Age=3600`.
  Kernel profile: token `generate` 1.6% self, `appendSetCookie` 1.0% self (about 3% of
  request CPU, single profile).
- Impact: token-authenticated API clients (mobile, server to server) never send the cookie, so
  every response pays token generation and carries `Set-Cookie`, which also makes GET responses
  uncacheable by shared caches and CDNs.
- Simplest fix: skip CSRF for requests authenticated by bearer token and for safe methods on API
  routes, or mint the cookie only on an explicit endpoint. Behaviour change for browsers that
  relied on the implicit cookie.
- Effort: S

## Checked and sound

- Middleware composition: about 0.25 us per extra layer; 10 and 50 extra no-op layers moved
  throughput by less than the noise (3,228 and 2,945 rps vs 3,384).
- Auth and tenant resolution on the request path (in-memory auth, column tenancy) add no
  measurable cost (3,267 and 3,489 rps vs 3,384).
- Database connections are acquired per statement, not held for the request: pool of 2,
  handlers sleeping 100 ms, 20 connections give 195 rps with or without a query.
- No steady memory growth: server heap 6.5 MB at start, 7 to 8.5 MB from 10,000 to 100,000
  requests, RSS 80 to 85 MB; worker heap flat at about 1.6 MB over 50,000 jobs.
- Eager loading issues one batched query per relation (not N+1); `chunkById` streams 100k rows
  in 219 ms with flat memory.
- Tracing middleware cost is inside the noise (285/229 us default vs 251 us with
  `OTEL_SDK_DISABLED`, 253 us with `always_off`), even though it samples 100% by default.
- Enqueue throughput (119k jobs/s lists, 48k+ streams) is far above worker throughput.
- Route matching at 5,000 routes: Strata adds no per-route cost (3,214 rps on `/api/ping`); the
  slowdown on the last parameter route (2,511 rps; bare Bun 70,545 vs 17,715) is Bun's own
  native router, not Strata.

## Not checked

MySQL, Redis Cluster, multi-process contention on one Redis, real session/token auth backed by
the database, `APP_ENV=production` boot end to end, web (HTMX/SPA/Eta) routes, and the outbox
relay throughput (outbox findings are in the ledger).
