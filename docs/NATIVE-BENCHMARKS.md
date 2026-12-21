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
scripts/with-host-env.sh bun scripts/bench-commerce.ts shop.jsonl
python3 scripts/bench-commerce.py shop.jsonl
docker compose down --volumes
```

Append `--quick` to the Bun benchmark command to exercise the assertions once
with four samples. The summary script requires a complete comparison.
The **Commerce benchmarks** workflow runs manually or on eligible branch pushes
whose last commit includes `[bench-commerce]`. It retains the runner details,
candidate SHA and JSONL for 14 days.

The runner installs exact published 12.0.1 and 13.0.0 dependencies with their
respective generators. The candidate uses the workspace generator and packed
runtime packages. All three execute the same fixture in separate processes,
each with a new database, restricted runtime role and Redis namespace. Each
round rotates which release runs first. Installation, seeding and initial sign-in
are outside the timed workloads.

Each round includes 120 observations per workload. Four concurrent clients
exercise the login page, an authenticated React catalog, filtered pagination,
relationship hydration, alternating authorized workspace identities, cache
hits and misses, a 64 KiB multipart upload with a checksum, invalid form
submissions and transactional checkout. The fixture checks denial across
workspaces, stock isolation and rollback on duplicate orders. Contention
measures one group of four simultaneous readers per cold key and verifies
a single fill. Jobs measure sequential Redis dispatch through handler return.
The outbox starts after checkout. The summary divides delivery count by batch
drain time and reports enqueue-to-completion latency including backlog wait.
Do not interpret it as steady-state polling latency.

Times use nearest-rank percentiles within each round. The report takes the
median of the three results for each metric. CPU includes the loopback client,
server and measurement work in one Bun process. RSS is a sampled process peak
within each workload and includes retained memory. Event-loop lag uses a 5 ms
timer. Active and open connection peaks are sampled around every 20 ms and
can miss short transactions. SQL counts and execution time exclude the
observer role. Transaction and settings counts classify common statement
prefixes. Total SQL time can overlap across connections. Compare changes on
multiple runners before attributing a small latency delta to the framework.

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
