# Verification: perf (findings/perf.md) + deferred full-scale runs

Verifier folder: `/tmp/claude-0/s/584444167283/scratchpad/audit/verify-perf/` (`$V`). Own scripts in `$V/bench/`
(the same files are copied into `$V/benchP/`, `$V/benchI/` and `$V/benchF/`, whose `node_modules` point at the
package variant under test).

- Packages: I built core and bootstrap myself in a detached worktree at fd925219 (`$V/wt`, now removed). My
  `dist` is byte-identical to the auditor's unpatched copy (`diff -rq`: no differences). Variants:
  `orig` (main), `apatch` (the auditor's patched copy: only `entries/runtime/application.js` and
  `entries/contracts/token.js` differ), `idx` (my journal index plus lazy snapshot) and `full` (`idx` plus the
  token cache). My source diffs are in `$V/patch-full.diff`, `$V/patch-idx-plus-lazy.diff`,
  `$V/patch-a1-prune-worklist.diff` and `$V/patch-a2-lazy-snapshot-fixed.diff`.
- The main checkout moved to e32c22ca during my run. That commit changes none of the measured paths
  (httpPersistence policy `run` became async; request-id validation; outbox).
- Machine: 4 vCPU, Bun 1.4.4 (`.bun-version` asks for 1.4.5). I cleared `BUN_OPTIONS` for every measurement.
  Load average was 0.3 to 1.7. Each figure is the median of 3 runs `[min..max]` (5 runs in-process, 9 for
  imports), and NOISY means the spread is over 20%.
- HTTP load: my own client (`client.ts`/`http.ts`). It runs 2 client processes x 32 keep-alive connections, with
  2 s warm-up and 8 s measurement. It also measures server CPU per request from `/proc/<pid>/stat`, which does
  not depend on how fast the client is. Server stdout goes to /dev/null, which flatters Strata's logging cost.
- Services: my own Postgres database `audit_verify_perf` (dropped at the end) and a private redis-server on
  127.0.0.1:6397 (shut down at the end). I did not touch the shared Redis.

## Table

| ID | Verdict | Severity (reported -> verified) | Proof | Duplicate of | Fix note |
| --- | --- | --- | --- | --- | --- |
| PERF-01 | CONFIRMED | critical -> high | `bench/createMany.ts` (orig): 250: 390 ms [369..436]; 500: 1,297 ms; 1000: 5,210 ms [5,161..5,576]; 2000: 21,088 ms [19,899..22,741] (10.5 ms/row); 4000: 84,228 ms (single run). Per-row time doubles with N, so 10k extrapolates to about 9 min. Profile at N=1000: `pruneGroups` 87.2% inclusive, `some`/`includes` 69%. `bench/invokeScale.ts` (K concurrent `boot.invoke`): 145 us [115..168] at 100 in flight, 468 us [427..543] at 4,000. `bench/ops02.ts pin` (each execution holds one resource, as a DB transaction does): K=250 250 ms, 500 1,846 ms, 1000 12,325 ms, 2000 104,168 ms [102,474..104,519]. Traced: resourceJournal.ts:603-623 (`pruneGroups` loops over every task key: `groupResources` + `definitions.some(requires.includes)`), called at :273 after every finalization; hasMany.ts:239 `Promise.all` of creates. | OPS-02 (same root cause; OPS-02 owns the concurrency numbers) | The auditor's patch is correct but incomplete (see "PERF-01 and PERF-02 fixes" below). It passes all 447 application tests, and the 4 pruning tests that fail when pruning is disabled. It makes createMany linear (10k: 3,465 ms [3,378..3,620]). But it only fixes `pruneGroups`. With one resource per execution it stays quadratic: K=2000 2,250 ms, K=4000 8,518 ms; profile `blockedGroups` 62% + `reverseResources` 19%. Postgres K=1600: 12.0 s, only half of the 22.5 s. The full index makes all of them flat. High, not critical: no data loss and the process recovers. It is still the top performance item, because cost per execution grows with the number in flight (metastable under load). The proposed wall-clock regression test breaks CLAUDE.md item 7; count visited resources instead. `createMany` does not need to become sequential: with the index it is linear (0.33 ms/row). Not breaking, no stored format. |
| PERF-02 | CONFIRMED (corrections) | high -> medium | `bench/http.ts` `/api/ping`, same JSON: bare 108,988 rps [104,521..110,069], 8.8 us server CPU/req. Strata orig 3,372 rps [3,318..3,572], 305 us CPU/req; rerun 3,572 [3,355..3,694], 296 us. That is 3.1% of bare. One `SELECT 1` per request (pool 10 both, 1 transaction/request both, from `pg_stat_database` xact delta): bare 30,243 rps, 31.8 us CPU/req; Strata 1,684 rps [1,638..1,726], 714 us CPU/req (5.6%). Concurrency 1: bare 12,495 rps p50 0.07 ms; Strata 1,663 rps p50 0.52 ms. In-process sequential (`bench/inproc.ts`): bare 0.8 us; empty `application.run` 43.0 us; persistence invoke 42.7 us; kernel route 182.8 us [170.5..196.4]. Counted per request (worktree source, prototype counters): 2 `application.run`, 4 `finalizeGroups`, 6 snapshot publishes (`view`), 16 `reverseResources`, 4 `blockedGroups`, 14 container resolves + 6 sets (2 token validations each), 95 `Object.freeze`. | HTTP-16 (same measurement); DBO-09 (per-operation cost); cliff part = PERF-01/OPS-02 | Medium: it is a constant cost per request, not a cliff. The part that grows with load belongs to PERF-01. Correction: the auditor saw no HTTP gain from its own patch ("within noise"). My non-overlapping triples show +30% (4,378 rps [4,267..4,398], 240 us CPU). All three fixes together give 4,817 rps [4,432..4,963], 216 us CPU (+35 to 43%), and +87% on the one-query route (3,153 rps, 392 us). Do not merge the two executions. That would make execution identity mutable, against the trusted-envelope rule (TENANCY.md:51) and CLAUDE.md item 6. Details are in the section below. |
| PERF-03 | CONFIRMED | high -> high | `bench/cache.ts amp` (QUEUE_DRIVER=redis, lists): writes in one transaction -> queued `cache.invalidate-tags` jobs: 1 -> 1, 100 -> 100, 1000 -> 1000, all `{"tags":["notes"],"scope":null}`. `bench/cache.ts flush` (private Redis): 10,000 entries, flush of an absent tag 51.3 / 54.3 / 55.0 ms, with concurrent PING max 50.6 / 53.4 / 53.9 ms. 100 entries: 1.2 to 1.3 ms. `forget(one key)` at 10,000 entries: 50.3 ms. Traced: invalidateCacheOnModelWrite.ts:74-81 (one dispatch per after-commit write); redisCacheScript.ts:140-157 (`tags`/`prefix`/`invalidate` all `ZRANGE 0 -1` plus `cjson.decode` of every entry, plus `HKEYS` of the metadata). | Cache-scan half = OPS-04 (design gap, REDIS-CACHE.md:74). Unique here: one job per write, not deduplicated. | The scan cost is a documented boundary ("Lua scans ... still block Redis"). The write amplification is not documented and is the real defect. Fix: collect tags per transaction/execution and dispatch one deduplicated job after commit. That needs no stored-format change. Per-tag keys or versions are the OPS-04 redesign (move the cache namespace version). |
| PERF-04 | CONFIRMED (design gap) | high -> high | `bench/cache.ts ops`: raw GET+JSON.parse 24,311 ops/s (c=1) and 121,236 (c=32); `cache.get` hit 6,532 and 12,950; `remember` hit 7,882 and 14,225. Redis CPU (INFO commandstats): 58.6 us per EVAL, 1 EVAL per get, vs 0.51 us per raw GET (about 115x). The c=32 raw figure uses 32 connections against the store's one client, so use the Redis CPU figure as the fair one. `cap 20000`: boot fails "maxEntries must be between 1 and 10000."; default `DEFAULT_CACHE_MAX_ENTRIES = 100` (bootstrap/config.ts:39). | OPS-04 (owner, verified high design gap) | Documented at REDIS-CACHE.md:74-82 (one slot, 1..10,000 entries, scans block Redis). It still blocks a real need (working sets above 10k, many tenants). Fix as OPS-04: per-entry keys with native TTL, tag versions. Moves the cache namespace version. |
| PERF-05 | CONFIRMED (documented design gap) | high -> medium | `bench/throttle.ts` (no REDIS_URL, `TRUST_FORWARDED_FOR=true` only to vary clients), 3 runs identical: `200x10000, 503x100; first 503 at client #10001; fresh client after: 503 {"error":"Rate limiting is temporarily unavailable."}`. Traced: boundedThrottleStore.ts:46-85 (`null` when full), memoryThrottleMiddleware.ts:61-63, httpKernel.ts:319-331; one shared store for all module routes (buildModuleRoutes.ts:38). | OPS-08 / HTTP-10 (owner OPS-08, verified medium) | The auditor missed that TENANCY.md:153-161 declares fail-closed saturation deliberate. Its "evict oldest" fix would let an attacker reset a victim's login counter by churning identities. Prefer the OPS-08 fix: IPv6 /64 aggregation plus an overflow bucket with its own limit, and `maxBuckets` in config. Memory only. |
| PERF-06 | CONFIRMED | high -> high | `bench/throttleRedis.ts 50` (private Redis, limit 10/min), 3 runs identical: Redis clients 0 after boot, 51 after hitting 50 `wrapApi` routes once. 12 requests on a plain module route: `200 x10, 429 x2`. On a `wrapApi` route (already hit once): `401 401 401 401 429 ...`, so the 5th request is refused (double count). Traced: httpKernel.ts:376-381 (`wrapApi` -> `wrap(['api','authenticated'])` -> a new `group('api')` per handler), throttleMiddleware.ts:140-148 (lazy `new RedisClient` per throttle). | HTTP-01 (owner, verified high) | Fix as HTTP-01: one throttle (and one client) per application, and mark the request as throttled so nested groups skip the second consume. Not breaking. |
| PERF-07 | CONFIRMED | high -> medium | `bench/boot.ts` (fresh process, defineApp -> listening): 100 routes 53 ms; 1000 381 ms [333..431] NOISY; 2000 1,183 ms; 4000 4,906 ms [4,218..5,587] NOISY; 5000 7,690 ms [7,563..8,352]. Grows about 4x per doubling. Traced: routeCompiler.ts:233-235 (`readRouteInventory(...).filter(path)` per path), :317-321 (`inventory.some` per implicit HEAD), routePlan.ts:23-26 (`composeRouteMaps` recompiles). | HTTP-05 (owner, verified medium) | Medium, like HTTP-05: boot time only, and seconds only past about 2,000 routes. Fix as proposed: a `Map<path, entries>` and a HEAD `Set`, and no recompiling of compiled maps. S, not breaking. |
| PERF-08 | CONFIRMED | medium -> medium | `bench/hydrate.ts` (Postgres `wide`, 8 columns incl. jsonb, numeric, timestamptz, boolean). 10k rows: raw 18 ms, repository 25, projection 23, model `get()` 290 [193..324] NOISY (15.8x). 100k: raw 152 [133..163] / 159 [149..176], repository 192 / 190, projection 220 / 247, model 2,216 [2,179..3,014] NOISY / 2,190 [2,117..2,649] NOISY (13.8 to 14.5x raw, 11.5x repository). I could not reproduce the heap per row: `heapUsed` after `Bun.gc` gave about 0 for every path, so I do not rely on it. | DBO-07 (owner, verified medium) | Fix per DBO-07's verifier: skip `structuredClone` for primitives and drop the double snapshot in `hydrate`. That halves the cost, but per-row `construct` and observer cost remain. Pin the detached-copy invariants first (CLAUDE.md item 5). |
| PERF-09 | PARTLY | medium -> medium | `bench/insert.ts` (10,000 rows): raw multi-row 111 ms [82..120] NOISY; raw single-row sequential 2,404 ms; raw single-row in one tx 856 ms; ORM `create()` loop 13,386 ms [12,235..14,142]; ORM loop in one transaction 8,659 ms. | DBO-20 (bulk insert part) | The comparison is unfair. "60 to 100 times slower than the database allows" compares N single-row creates with one multi-row statement. For the same statements the ORM is 5.6x raw (10x inside a transaction), about 0.8 to 1.1 ms of overhead per create (DBO-09 operations, inline invalidation job, PERF-01). The missing `insertMany` is real: its fix is additive, chunked by the 65,535-parameter limit, with one write effect per chunk. |
| PERF-10 | CONFIRMED | medium -> medium | `bench/stall2.ts`: server stdout piped into `sleep 60` (a reader that never reads), 3 runs identical: `answered=256, first timeout at request #257; another route afterwards: timeout` (whole process frozen). Control `bench/stall.ts` (Bun parent with `stdout:'pipe'`, never read): 2,000 answered. The Bun parent buffers about 488 KB itself, so the stall needs a real undrained OS pipe. Traced: logger.ts:11-29 (`console.log` per line, no level), requestLoggingMiddleware (one line per request). | Related OPS-12 (`LOG_LEVEL`, content) | Fix as proposed: `LOG_LEVEL`, an access-log switch, and a non-blocking bounded writer with a drop counter. Not breaking. |
| PERF-11 | CONFIRMED (share corrected) | medium -> medium | `bench/importTime.ts` (fresh process, 9 runs): `node:path` 1.4 ms; `@getstrata/core` 138.5 ms [124.6..164.3] NOISY, +30 MB; `errors/http` 3.3 ms; `database/model` 130.5; `@getstrata/bootstrap` 206.0 NOISY; OTLP exporter alone 90.4, sdk-trace-node 64.8. `bench/importAfterOtel.ts` (OTel preloaded): core root 51.2 ms [42.0..57.9]. Static OTel imports: dist index.js:17307-17321. | none | OTel is about 87 of 138 ms (63%, not 78%). A lazy `import()` of the SDK/exporter when an endpoint is set brings the root to about 50 ms, not below the 40 ms target. TRACING.md:9 already says "no endpoint means no exporter", so lazy loading matches the docs. Not breaking. |
| PERF-12 | PARTLY | medium -> medium | `bench/dup.ts` on my build: core 216 JS files, 2,278 KB, repeated module copies 1,252 KB (55%, not 74%); bootstrap 616 KB, 417 KB repeated (68%, not 82%). Most copied: `asyncContextStore` x35, `appEnv` x30, `appKeyPrefix` x24 (core); `config` x14, `httpKernel` x12 (bootstrap). | TOOL-02 (owner; its verifier's split build: -49%) | The magnitude is overstated (the auditor's "unique code about 547 KB" undercounts). The direction holds. Fix and effort as TOOL-02 (L: bootstrap still inlines core modules). |
| PERF-13 | CONFIRMED | medium -> medium | `bench/queue.ts` (private Redis, 200 jobs of 20 ms, one worker), 3 runs each: lists 45.6 / 45.6 / 45.7 jobs/s; streams 45.4 / 45.5 / 45.3 jobs/s (serial ceiling 50). Traced: redisQueue.ts:465-497 (`while (!stopping) await processNext()`); no `concurrency` anywhere in src/core/queue; QUEUES.md says nothing on concurrency. | none | A design gap, not documented. Fix: `concurrency: N` with N in-flight `processNext()`. Drain on stop, lease renewal and quarantine must cover every in-flight message (CLAUDE.md item 1; add cases to the queue admission/stop tests). Additive. M. |
| PERF-14 | CONFIRMED | low -> low | `curl -D -` against `bench/srv-strata.ts`: three cookieless GETs `/api/ping`, one with `Authorization: Bearer abc`, each `set-cookie: strata_csrf=<new token>; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600`. CSRF middleware is 4.8 to 5.6% of kernel-route CPU in my profiles. | HTTP-23 (owner, verified low) | Fix as HTTP-23. The cookie format does not change. |

Verdicts: 12 CONFIRMED, 2 PARTLY (PERF-09, PERF-12), 0 REFUTED, 0 DEFERRED. Severity changes: PERF-01
critical -> high, PERF-02 high -> medium, PERF-05 high -> medium, PERF-07 high -> medium.

## PERF-01 and PERF-02 fixes (item 3)

### The auditor's experimental patch

1. **Prune worklist with counts (PERF-01).** I ported it to TypeScript in my worktree: `Map<group, resourceCount>`,
   `Map<key, requiredBy>`, and a worklist from the finalized groups up through `requires`. Results:
   - All 447 tests pass (`tests/unit/application*.test.ts` + `resourceJournalConcurrency.test.ts`).
   - With pruning disabled, 4 tests fail. So pruning is pinned, and the worklist passes them.
   - Ordering and ownership are unchanged. The only semantic difference is timing: a sealed but not yet
     finalized group is pruned at its own finalization, not at someone else's. Every task group is sealed and
     then finalized (application.ts:495-500, executionTasks.ts:237), so the end state is the same.
   - Verdict: correct, but it removes only one of five app-wide scans. With one resource per execution (every
     DB transaction pins one, transactionSession.ts:800) it is still quadratic:

     | Variant | K=2000 pin | K=4000 pin | Postgres K=1600 |
     | --- | --- | --- | --- |
     | orig | 104 s | not run | 22.5 s |
     | auditor's patch | 2.25 s | 8.5 s | 12.0 s |

     Profile of the patch: `blockedGroups` 62%, `reverseResources` 19%.
2. **Lazy snapshot (PERF-02).** This patch is **wrong**:
   - `result()` still reads `this.snapshot` directly (application.ts:813-817). The patched copy returns a stale
     `StopResult.snapshot`: my runs on it print `stop successful true phase constructed`.
   - Ported to source, it fails 70 of 447 tests.
   - With `snapshot: this.state` in `result()`, all 447 pass.
   - `state` has no reader on the hot path. Its only readers are `bunChildResource.ts:261,271` and the stop result.
3. **Token `WeakSet` cache (PERF-02).** Correct. A valid token is frozen with `Object.prototype`, so a positive
   result cannot become false. Proxies are bound by the same invariants. It passes 1,233 unit tests.
   `identity()` in container.ts validates twice per call (`assertServiceToken`, then `serviceTokenKey`), which
   is about 40 validations per request.

### Simplest correct design (prototyped, tested, measured)

**Journal index.** About 110 lines in `resourceJournal.ts` (`$V/patch-full.diff`). The design keeps the one journal (the sole
engine) and its global insertion-ordered map for app-wide sweeps (stop, drain, `view`). It adds two indexes:
- `byGroup: Map<groupKey, Map<id, Resource>>`: live resources per group.
- `dependents: Map<key, Set<groupKey>>`: the reverse of `requires`.

Selected finalizations use only these indexes:
- the resource list, sorted by `order`, which equals insertion order, so failure order is unchanged;
- the deletion of released resources;
- the worklist prune;
- the duplicate-name check in `acquire`;
- `reverseResources(selected)`, with the same comparator;
- `blockedGroups(selected)`. It scans only the selected groups and their transitive dependents. Only a resource
  in a group that requires S, or in S itself, can add S to the blocked set, and both walks stop at pruned groups.
  So membership for the selected keys is identical to the original.

**Lazy snapshot.** A dirty flag. `state` and `result()` build the snapshot on read.

**Token cache.** As above.

Checks on the prototype:
- `tsc --noEmit` is clean.
- 447 application tests pass, and 1,233 unit tests across 81 files that use applications or the journal.
- 4 Postgres integration tests pass (databaseSessions, applicationPostCommitDrain, boundPersistence,
  applicationCacheOwnership).
- Not breaking, and no stored format is involved.

| Measurement | orig | auditor's patch | index + lazy (+ token) |
| --- | --- | --- | --- |
| K in flight, 1 resource each: 250 / 2000 / 4000 / 8000 | 250 ms / 104 s / - / - | 54 ms / 2.25 s / 8.5 s / - | 7 ms / 79 ms / 155 ms / 407 ms (30 to 51 us/exec, flat) |
| Postgres tx, pool 50, 20 ms: K=100 / 800 / 1600 (ideal 40 / 320 / 640 ms) | 153 ms / 5.6 s / 22.5 s | 129 ms / 3.4 s / 12.0 s | 76 ms / 453 ms / 897 ms |
| 10 operations per execution, K=2000 | 10.7 s | 525 ms | 581 ms |
| `boot.invoke` per invoke at 100 / 4000 in flight | 145 / 468 us | 76 / 76 us | 43 / 54 us (full) |
| `createMany(10000)` | about 9 min (extrapolated) | 3,465 ms | 3,344 ms |
| HTTP `/api/ping` rps, CPU/req | 3,372 / 3,572; 305 / 296 us | 4,378; 240 us | 4,639; 227 us (idx); 4,817; 216 us (full) |
| HTTP one query rps, CPU/req | 1,684; 714 us | not run | 3,153; 392 us (full) |
| In-process route / empty run (sequential) | 182.8 / 43.0 us | 145.0 / 30.8 us | 143.9 / 24.7 us (full) |

For a regression test, count the resources visited per finalization through an internal hook, not wall time
(CLAUDE.md item 7). Test K=10 against K=2000.

### PERF-02: per-request costs, by profile

`bench/kprof.ts` CPU profile of the kernel route, classified by innermost framework frame (`bench/profcat.ts`).

**orig, 64 concurrent:**

| Component | Share |
| --- | --- |
| Journal | 25.5% |
| Execution engine (context, abort subscriptions, task nodes, ALS frames) | 19.1% |
| Token validation | 9.5% |
| Snapshot publish (`view` + `freeze`) | 8.5% |
| Per-execution service graph | 3.3% |
| Bindings | 2.3% |
| Bootstrap glue | 3.4% |
| Middleware (tracing 5.3, CSRF 3.6, security headers 2.6, CORS 2.4, throttle, logging, request id) | about 25% |

**full fix, 64 concurrent:**

| Component | Share |
| --- | --- |
| Execution engine | 27.6% |
| Journal (constant now: group registration, freeze, async finalize chain) | 19.9% |
| Service graph | 5.4% |
| Glue | 4.4% |
| Bindings | 3.2% |
| Middleware | about 30% |

Which of these costs are needed:
- **Snapshot per journal change: not needed.** It runs 6 times per request, and `state` has no hot-path reader.
  Make it lazy, and `result()` must read through the getter.
- **Token re-validation per lookup: not needed.** Cache it.
- **App-wide journal scans: not needed.** They make per-request cost depend on the number of executions in flight.
  That is why the auditor's own patch already gives +30% at 64 connections. Use the index.
- **The journal itself per execution: needed.** It provides LIFO cleanup, the blocked-provider rule and retained
  resources. It now costs a constant 10 to 15 us per execution. An optional further step is to create the root
  task group lazily, on the first acquisition.
- **Two executions per request: needed by the security model.** httpPersistence.ts:103-111 runs identity metadata
  as a system actor before principal and tenant are known. :221-243 then admits the business execution with an
  immutable trusted envelope (TENANCY.md:51: "establish a fresh owned execution from a trusted actor/tenant
  envelope").
  - Cost: one invocation is 25.6 us (full) to 42.7 us (orig), so two are about 35% of the in-process route.
  - Merging them would need mutable execution identity, which breaks CLAUDE.md item 6. The HTTP verifier also
    calls it a policy change.
  - Keep both and lower the fixed cost per execution instead: envelope normalisation through
    `getOwnPropertyDescriptor`, two abort-listener subscriptions, and frozen task frames.
  - An optional fast path that skips the metadata execution for credential-less requests would need a new opt-in
    metadata contract, so it is not the default.

With every unneeded cost removed, the floor is about 145 us in-process and 216 us of server CPU per trivial
request. That is far from the auditor's 30 to 50 us target, so that target is not reachable without changing the
execution model.

## Deferred runs

| ID | Deferred part | Result at full scale | Verdict |
| --- | --- | --- | --- |
| HTTP-05 | 4000/8000-path compile (`$V/tests/routeScale.test.ts`, run from /home/user/strata against main source, GET+POST per path, 3 runs) | 1000: compile 46 ms NOISY, two extra composeRouteMaps 363 [335..399]. 2000: 99 / 1,290 [1,283..1,444]. 4000: 393 [384..403] / 5,686 [5,487..5,725]. 8000: 2,171 [1,595..2,485] NOISY / 28,351 [28,138..28,613] ms. `buildModuleRoutes+wrapApi` 45 / 120 / 407 / 1,865 ms. Real boot (PERF-07): 5,000 routes 7.7 s. | CONFIRMED at full scale: quadratic, matches the report (5,532 / 25,294 ms). Severity stays medium per verify/http.md. |
| HTTP-16 | raw Bun vs framework req/s | Bare 108,988 rps vs Strata 3,372 / 3,572 rps (3.1 to 3.3%); server CPU 8.8 vs 296 to 305 us per request; in-process route 182.8 us vs 0.8 us. With one query: 30,243 vs 1,684 rps. | CONFIRMED. The report's raw figure (55,667 rps) is half of mine, probably because of its client or concurrent load; the framework figure agrees. The fix note is in PERF-02 above. |
| DBO-07 | 100k rows on Postgres | `bench/hydrate.ts` 100k x 8 columns: raw 152 to 159 ms, repository 190 to 192 ms, model `get()` 2,190 to 2,216 ms (13.8 to 14.5x raw), projection 220 to 247 ms. Heap per row not reproduced (method gave about 0 for every path). | CONFIRMED (report: 1,917 ms vs 105 ms raw). Medium, as verified. |
| OPS-02 | K=1600 Postgres, K=2000 trivial | `bench/ops02.ts pg` (pool 50, `pg_sleep(0.02)` in a transaction): K=100 153 ms [135..157]; 400 1,517; 800 5,615 [5,236..5,633]; 1600 22,543 ms [22,384..22,641] (ideal 640 ms). `pin` K=2000: 104,168 ms [102,474..104,519], 52 ms per execution (report: 100,753). `ops` (10 operations per execution, no resources) K=2000: 10,698 ms. | CONFIRMED at full scale (report: 21,679 ms and 100,753 ms). With the index the same runs take 897 ms and 79 ms. High, as verified. |

## New findings

None. The corrections that matter:
- The auditor's lazy-snapshot experiment breaks `StopResult.snapshot`.
- Its prune-only fix leaves resource-holding executions quadratic.
- Its "no HTTP gain" conclusion is wrong (+30%).
- PERF-09 compares against a different operation.
- PERF-05 ignores a documented boundary, and its fix weakens the lockout guarantee.
