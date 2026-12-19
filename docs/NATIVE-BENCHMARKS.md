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
