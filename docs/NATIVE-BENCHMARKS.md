# Native Bun benchmarks

Use a disposable local PostgreSQL and Redis installation. The benchmark creates
a generated React application, a database and a dedicated runtime role. The
migration account needs permission to create roles and databases. The helper
drops these resources on exit. Redis uses a random key with a ten-minute TTL
and deletes it after the run. The S3 fixture and HTTP servers bind to loopback.

From a clean checkout with the repository's Bun version and npm available, run

```sh
bun install --frozen-lockfile
bun run build:packages
docker compose up -d postgres redis --wait
scripts/with-host-env.sh bun scripts/bench-native.ts 20 > /tmp/strata-bench.json
```

The optional argument sets the number of samples from 1 through 100. The
default is 20. A single sample is useful for checking the setup. Use the same
host, samples, CPU quota and Bun version on both revisions. Save the commit SHA
with each result. Run repeatedly on an idle host before acting on a change.

## Reading the JSON

Each workload runs once to warm up, then collects timed batches after a forced
collection. The generated app uses fresh processes instead. Median and p95 use
nearest ranks. Throughput divides total operations by summed batch durations.
CPU time includes all process threads across the timed batches. RSS growth is
sampled every 2 ms and after each batch, relative to the warm baseline. RSS
includes allocator retention and local servers. Short peaks can be missed.
Compare growth across payload sizes and repeated runs before drawing conclusions
about memory bounds.

| Measurements                | Work per batch                                                                                                                                                                                                          |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| metadata, jpeg, webp        | Read a deterministic 1280 × 720 RGB PNG or convert it to 320 × 180 at quality 60 and 90. Compare encoded sizes in bytes.                                                                                                |
| upload                      | Feed 64 KiB multipart chunks through the upload parser, store locally, verify length and delete. Sizes are 1, 32 and 128 MiB. A separate check verifies rejection one byte over the limit.                              |
| download, range, revalidate | Stream a 32 MiB file through Bun HTTP, request the first 128 bytes and check the range response, or revalidate its ETag for a 304.                                                                                      |
| s3Put, s3Get                | Stream 1 MiB through the native Bun S3 driver and a local file-backed HTTP fixture. This covers single-object transfers. Cloud latency, multipart completion, authorization and durability need separate qualification. |
| argon                       | Run one or four concurrent framework Argon2id hashes. Compare CPU, elapsed time and RSS together.                                                                                                                       |
| select, transaction, pool   | Run a PostgreSQL query alone or inside a transaction, then issue eight concurrent queries with 2 ms sleeps against a four-connection pool. Count distinct backend PIDs across batches including warmup.                 |
| redis                       | Compare a fresh connection with a reused connection, then compare 32 sequential GETs with 32 concurrent GETs using native automatic pipelining.                                                                         |
| generated                   | Import the generated bootstrap module, start HTTP without migrations, request the first and second React home pages and fetch CSS followed by conditional revalidation.                                                 |

The generated fixture uses cookie authentication, no tenancy, local mode, array
cache and a synchronous queue. Preparation and migration happen once outside
timing. Process lifetime includes shutdown. Cold imports use a fresh Bun process
with filesystem caches intact. Page latency includes loopback HTTP and response
consumption. The generated server-rendered home page currently has no hydration
bundle. The script count records this assumption. If the page acquires client
scripts, add a browser measurement for hydration before attributing interactive
latency to SSR.

## HTTP route registration

After `bun run build:packages`, run `bun scripts/bench-routes.ts` on an idle
host. The script reports the median of three starts at 100, 1,000, 5,000 and
8,000 GET routes, times declaration compilation and listener registration
separately, and verifies a request to the last declared route. It enforces
a startup budget of 250 ms or 0.25 ms per route, whichever is greater.
Application boot and database startup are outside this measurement.

Large callable maps (at least 256 paths) use the same path index as the
socket-free test client. A complete literal match wins over a parameter,
then a trailing wildcard. Parameter decoding happens after matching.
Malformed parameter escapes on indexed paths return 400. Applications with
native assets or Bun-specific route syntax keep Bun's native dispatch for
the entire map so that asset precedence is preserved.

## Minimal HTTP request CPU budget

Use a disposable generated API app with no tenancy, array cache and a sync
queue. Add this route to the map returned by its `apiRoutes` function, alongside
the app's other route declarations. Run the migrations and start HTTP as usual.
Set `RATE_LIMIT_PER_MINUTE=10000000` and `LOG_LEVEL=error` for the benchmark so the
load stays below the rate limit and console output stays off the request path.

```ts
"/api/bench/minimal": {
  GET: context.kernel.route(() => Response.json({ ok: true }), {
    csrf: "exempt",
    middleware: [async (_request, next) => {
      const response = await next();
      response.headers.set("x-bench", "passed");
      return response;
    }],
  }),
},
```

On Linux, use the listening Bun process ID and a loopback URL.

```sh
bun scripts/bench-http.ts http://127.0.0.1:3000/api/bench/minimal "$SERVER_PID"
```

The client opens up to 32 simultaneous requests, consumes and validates every
response, and warms up for two seconds before three timed trials of three seconds
each. Each trial reports the number of completed requests, throughput, p50, p95
and p99 latency and server CPU per request. The script exits with an error if
the median trial exceeds 350 µs of server CPU per request. It also checks
the middleware marker, security header and request ID on every response. A
sample with zero CPU ticks usually indicates a supervisor PID and fails the run. Pass another budget
in microseconds as the third argument when qualifying a deployment against its
own requirements. Use the same architecture and Bun version, and repeat on
an idle host before acting on a change.

For a transport reference, repeat with a separate bare `Bun.serve` process whose
handler returns `Response.json({ ok: true })`. Pass `--bare` as the third
argument for that process only. The reference checks the body and status
and reports CPU and throughput without applying the application budget.

```sh
bun -e 'Bun.serve({ hostname: "127.0.0.1", port: 33901, fetch: () => Response.json({ ok: true }) })' &
reference=$!
trap 'kill "$reference"' EXIT
bun scripts/bench-http.ts http://127.0.0.1:33901/api/bench/minimal "$reference" --bare
```

Keep the client and app on
different CPU cores when available and alternate their run order between
revisions. The application adds request lifecycle, middleware, rate limiting,
and response handling. PostgreSQL CPU and client CPU are outside the server
CPU budget. Collect database statement counts separately when measuring routes
that use authentication or persistence.

## Comparing HTTP routes

Run the minimal route first with `kernel.route`. For a second profile, change
only the declaration to `context.kernel.read` and remove `csrf: "exempt"`.
Keep the middleware, path and handler identical. Use the same client and
response checks for both profiles. The second profile accepts GET and HEAD
handlers with no database ports. Anonymous requests in a non-tenanted app
using standard credentials skip the persistence execution. Throttling, body
limits, request deadlines, middleware and response policies still run. A
credential, custom authentication, RLS or a transport hook requiring ports
uses the ordinary execution path. Use `kernel.route` for protected endpoints
and for application code that needs database work.

For a routing reference, install Elysia in a separate scratch directory and
run the following server with the same Bun executable as the Strata app.

```sh
bun add elysia@1.4.34
bun -e 'import { Elysia } from "elysia";
new Elysia().get("/api/bench/minimal", () => Response.json({ ok: true }))
  .listen({ hostname: "127.0.0.1", port: 33901 })'
```

Pass the PID and URL to the client with `--bare`. This measures a dynamic
handler with the same JSON body. Like the bare Bun reference, it omits the
application security, identity, quota and observability layers. Report each
profile separately. Pin the server and client to different logical CPUs,
alternate the order of the profiles, and report trial medians and p95 latency.
Keep any run that misses the CPU budget visible alongside the other results.

## Comparing releases

The 350 µs ceiling catches severe slowdowns. A change can pass that ceiling
and still undo a useful optimization. For a release comparison, install both
sets of packed packages into identical applications, including the same
driver settings, route declarations, seed sizes and logging level. Verify
the response body and security headers before comparing rates.

Run paired trials on the same host, alternating the order (A, B, B, A).
Bracket each pair with the same bare handler. Keep individual sample counts,
server CPU per request, throughput, p50, p95, p99 and resident memory.
Record CPU throttling and virtual CPU steal time. If the unchanged handler
also shifts materially, repeat on a quieter host. Investigate sustained
changes around 5% in CPU or throughput and 10% in p95. A single run on a
shared host cannot establish a release regression.

Keep the following operation counts visible in ordinary regression tests.

- A nested validation callback runs once per applicable value. Check invalid
  paths as well as a successful request.
- A boot that migrates and checks readiness can share one file inventory.
  A subsequent boot must see new migrations.
- An eligible anonymous read needs no persistence invocation. Presenting
  credentials or selecting a tenant can change that path.
- Compare unguarded reads separately from conditional writes. Protecting a
  model update with `If-Match` adds a locking read. A single-tenant route
  can also need a transaction boundary. A route already running in its RLS
  transaction reuses it. Measure the SQL count alongside correctness under
  concurrent edits.

Check connection acquisition and release totals after the server drains.
Use a dedicated performance run for latency and memory comparisons. Keep
the per-change checks focused on counts, ownership and response semantics.

## Generated commerce application

Use a fresh disposable PostgreSQL 19 and Redis pair, with the local ports free.
The overlay enables `pg_stat_statements` at server startup. This procedure
creates and drops roles and databases. Use the repository root, an empty output
path and the pinned Bun version.

```sh
bun install --frozen-lockfile
bun run build:packages
export COMPOSE_FILE=docker-compose.yml:scripts/bench-commerce.yml
docker compose up -d postgres redis --wait
scripts/with-host-env.sh bun scripts/bench-commerce.ts shop.jsonl --baseline=14.1.0
python3 scripts/bench-commerce.py shop.jsonl
docker compose down --volumes
```

Append `--quick` for one correctness pair with four samples. The full comparison
uses four pairs in AB, BA, AB, BA order. `--baseline` defaults to the published
14.1.0 release. It accepts an exact stable release version. The runner reads the
candidate version from all five local package manifests and requires their versions
to agree. The JSONL records registry and packed provenance and the five package
integrities independently of their version numbers. The runner verifies the two CLI
distributions, installed runtime peer resolution, archive and registry integrity,
lock entries and package locations. Each set of cases gets a fresh generated app,
database, restricted runtime login, operations identity and Redis namespace.
Installation, seeding and initial sign-in happen before measurement. Summarize
older JSONL with the runner version that produced it.

| `--comparison`          | A                           | B                                         |
| ----------------------- | --------------------------- | ----------------------------------------- |
| `application` (default) | Published, explicit session | Packed, static API                        |
| `explicit`              | Published, explicit session | Packed, explicit session                  |
| `selection`             | Packed, explicit session    | Same packed packages, static API          |
| `same-version`          | Published, explicit session | Same published packages, explicit session |

Use `--shop-only` to run the shop, checkout contention, persistence, outbox and
soak workloads during each comparison. Run the controls sequentially on the same host.

```sh
for comparison in explicit selection same-version; do
  file="$comparison.jsonl"
  scripts/with-host-env.sh bun scripts/bench-commerce.ts "$file" --comparison="$comparison" --shop-only
  python3 scripts/bench-commerce.py "$file"
done
```

The **Commerce benchmarks** workflow runs manually or on eligible branch pushes
whose last commit includes `[bench-commerce]`. It retains the runner details,
candidate SHA and JSONL for 14 days. Its `controls` input also runs the three
comparisons above in the same job. After the direct test, run the following
diagnostics on the same disposable services to hold generated source constant.
The loopback relay counts completed PostgreSQL protocol cycles and adds zero
or two milliseconds to server replies. Compare the two releases within each
mode. Relay overhead makes these times unsuitable as direct server latencies.

```sh
for delay in 0 2; do
  file="wire-$delay.jsonl"
  scripts/with-host-env.sh bun scripts/bench-commerce.ts "$file" --fixed-source --wire="$delay"
  python3 scripts/bench-commerce.py "$file"
done
```

### Isolating Redis worker costs

Select the `redis` input when manually running **Commerce benchmarks** to run only
the queue comparison. It uses the chosen baseline generator for all three builds
and compares the published release, the packed candidate and a disposable candidate
build with `redisStreamsWorker.ts` restored from the baseline release tag. When the candidate
already uses the released worker, this third build is a repeatability check.
Each of the six possible orders runs once. Each worker warms up on 120 tenant jobs before processing
1,000 more at concurrency four. The `redis-tenant-sustained` rows in
`results/redis.jsonl` include CPU, loop lag, admission latency, completion
latency, retries and final reservation settlement time. The ordinary commerce
summary expects a two-way comparison and does not consume this file.

To run this comparison locally, supply the rebuilt core archive to
`scripts/with-host-env.sh bun scripts/bench-commerce.ts redis.jsonl --redis-control=/absolute/path/control.tgz`.
Use `--quick` for a single correctness round only.

### Reading the commerce measurements

- **Shop** uses 120 samples, normally four concurrent clients. It exercises
  React SSR, live session and bearer authentication, cross-workspace denial,
  filtered pagination, cache fills, invalid orders and a single hot stock row.
  A contended miss is a group of four readers with one loader. Refill includes
  invalidation. The separate non-tenant app checks public and per-user keys.
  `sustained-catalog` alternates 1,000 validated listing and detail requests at
  concurrency four. The static variant calls `Product.query()` in the actual routes.
- **Checkout** compares the hot row with a serial run, distributed stock and
  eight clients in two workspaces. The fixture reconciles all stock, order
  references and outbox events and verifies rollback on duplicate references.
  Stock update duration includes time waiting for locks. Sampled waiting
  sessions do not give an exact per-request lock duration. Checkout uses the same
  direct SQL and transactional outbox route in every comparison.
- **Persistence** measures root transaction entry, nested savepoints, primary-key
  lookup and warm selection in a tenant-owned execution. Model selection constructs
  250 query builders per sample and executes zero SQL statements. The report divides
  batch time and CPU by 250. It reports p50, p95 and p99 when the sample size permits,
  process CPU, sampled RSS, loop delay and connection-pool wait. The relay adds
  PostgreSQL protocol cycle counts.
- **Components** measures login and token issuance, one session selecting two
  memberships, ORM and native SQL over 1–1,000 records, rendering, multipart
  and storage work. Stages overlap. Do not sum them. Costly password operations
  use 12 samples, large file cases 24–48 and 1,000-row cases 40.
  `orm-models-1000` queries and materializes models. `orm-hydrate-1000`
  starts with existing rows and `orm-serialize-1000` serializes loaded models.
  `multipart-64k` includes authentication, database work and Bun's
  `request.formData()`. Use `file-streaming-multipart-64k` for the separate
  guarded streaming parser.
- **Workers** measures a 120-delivery checkout backlog separately from two
  listeners under low-volume, closed-loop publication. Persisted delivery
  time includes polling. Listener time covers the handler body. Redis job
  admission ends at handler entry. Bounded job latency ends at handler
  completion and batch throughput includes final reservation settlement.
  Redis command counters include server-side script operations. Use a
  dedicated Redis server.
- **Soak** uses one warm-up and three mixed HTTP intervals. Scheduled work,
  queue and outbox runs and repeated boot and drain occur between intervals.
  Check the resource journal and database sessions after shutdown. RSS can
  include retained allocator pages. Unavailable process counters are null.

Each direct comparison reports medians of round estimates, plus the median and
range of paired rate changes. The summary suppresses tails for fewer than 100
samples. Protocol runs use 20 observations per case. CPU includes the client
and sampler in the Bun process. Memory and event-loop delay are sampled every
5 ms. PostgreSQL activity is sampled every 20 ms and can miss short operations.
HTTP pool counters cover the main application. Releases follow from successful
acquisitions and the change in outstanding reservations. SQL totals exclude the
observer role. Execution times on different connections can overlap. A protocol
cycle ends at ReadyForQuery and can carry several statements. A cold parse may
add a cycle. Connection startup is counted separately and pipelining can overlap
cycles. The relay never records query payloads.

### Authenticated reads in 14.1

A warm bearer cache hit uses four separate transaction-local settings calls.
Token, account, membership and business policy scopes have different authority
or lifetimes. No product SQL runs on a hit. The built-in workspace lookup runs
one read on its dedicated operations connection using PostgreSQL's implicit
statement transaction. Custom resolvers keep an explicit transaction. This
removes two control statements, leaving eight control statements, four settings
statements and four reads. The lookup still acquires a connection. A connection
failure before this read now maps to the standard generic HTTP 503 response.

### 14.0.0 candidate results

[Runner comparison at aa63f8bf](https://github.com/EyK-26/strata/actions/runs/50776344400)
used Bun 1.5.0. Rates below are operations per second. The last two columns
show 95th percentile latency in milliseconds on the same runner. The outbox
row counts deliveries and includes the initial queue wait in its percentiles.

| Workload                |  12.0.1 |  13.0.0 | Candidate | 13 p95 | Candidate p95 |
| ----------------------- | ------: | ------: | --------: | -----: | ------------: |
| `public-login-ssr`      |  437.88 |  450.76 |    447.50 |  17.86 |         18.10 |
| `session-catalog-ssr`   |  225.02 |  228.60 |    222.51 |  23.11 |         24.79 |
| `products`              |  244.97 |  245.84 |    242.03 |  22.38 |         21.11 |
| `detail`                |  321.46 |  319.80 |    322.75 |  17.99 |         17.37 |
| `workspace-alternation` |  318.02 |  330.67 |    325.40 |  15.84 |         18.95 |
| `cache-hit`             |  355.20 |  370.13 |    379.72 |  14.02 |         13.92 |
| `cache-miss`            |  301.13 |  303.61 |    307.80 |  17.05 |         16.42 |
| `cache-contention`      |   27.72 |   27.92 |     28.53 |  39.37 |         39.45 |
| `multipart-64k`         |  342.96 |  365.25 |    377.52 |  14.74 |         13.90 |
| `form-invalid`          |  372.98 |  376.81 |    381.94 |  14.48 |         14.05 |
| `checkout`              |  262.10 |  265.56 |    269.98 |  22.51 |         20.24 |
| `outbox-drain`          |  176.28 |  178.46 |    180.98 | 724.00 |        715.00 |
| `redis-job`             | 1176.88 | 1195.03 |   1217.04 |   1.08 |          1.01 |

The [earlier comparison at ecc9461b](https://github.com/EyK-26/strata/actions/runs/50775320053)
predates the worker signal correction. On both runners, the authenticated SSR
catalog, filtered listing and alternating workspace reads had slightly lower
throughput than 13.0.0. The latency delta for alternating workspaces changed
direction between runs. This sample cannot establish a general speedup or a
repeatable workspace latency regression.

On both candidates, even a cache hit needed 18 SQL statements, including ten
transaction-control statements and four settings statements. A listing used 21
statements. Measure identity resolution, policy setup and connection round trips
separately before changing transaction scopes. Preserve live membership checks,
token revocation, per-request tenant selection and rollback semantics.
