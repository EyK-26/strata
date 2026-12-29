# HTTP performance comparisons

Use the **HTTP benchmarks** workflow for two independent runs. Select a candidate branch and provide a compatible baseline ref or commit. To request a comparison from a branch push, include `[bench-http]` in the tip commit message and change the benchmark, bootstrap or core. A push compares against the previous branch tip, falling back to the default branch on branch creation. The workflow never publishes packages.

To repeat a comparison against the same code after changing the benchmark, add a `Benchmark-Base: <full commit SHA>` Git trailer to the marked commit. The workflow accepts one lowercase 40-digit hexadecimal commit ID from the same repository.

For a local comparison, use Linux with Python 3.10+, g++ with C++20, taskset, at least two CPUs, and the pinned Bun. Install both checkouts with `bun install --frozen-lockfile`. Run from the candidate checkout with a new CSV path.

```sh
python3 scripts/bench-http/compare.py ../baseline . /tmp/strata-http.csv
```

Add `--quick` for a smoke test. Its short samples are unsuitable for comparisons.

## What runs

Both builds use the same fixture in a temporary directory inside each checkout, against its sources. The anonymous API keeps production response policy, deadlines, logging at error level, metrics, in-memory quotas and the tracing step of an application without a collector. It makes no SQL queries. The POST route explicitly exempts CSRF in this benchmark only. It validates and echoes a positive integer and short name. The harness checks the error response for invalid input, representative policy headers and zero database acquisitions. The Linux client checks every status, response length and payload. The servers listen only on loopback.

Each runner pins the two server processes to one CPU and the load generator to another. One server handles requests at a time. Each workload warms both servers for 1.2 seconds each, then measures six pairs with alternating first position.

- Saturation keeps 32 persistent HTTP/1.1 connections busy for two seconds per build. A final test repeats this with 256 active connections for the plain GET and validated POST. Compare requests/s, server CPU microseconds per response and latency under load.
- Fixed load offers 1,000 requests/s for three seconds with 32 or 256 available connections. Each socket carries one request at a time. Latencies are milliseconds. Scheduled latency includes issuing delay, including any wait for a free socket. `sent95` and `sent99` measure from the actual send. `delay95` and `delay99` measure the time before it. Percentiles cannot be subtracted to decompose latency.

Check `peak` and `mean_busy` for the maximum and time-averaged number of requests in flight. Opening 256 sockets at a fixed request rate can leave most sockets idle.

## Interpreting a run

The summary reports medians of batch statistics and the median change within pairs. Those can differ. The artifacts include both commit IDs, Bun revision, CPU model and raw samples with peak sockets in use and server CPU steal. Check the direction in each run separately. Hosted runner scheduling, hardware and contention vary. Small differences need repetition. The workflow checks correctness and retains observations without imposing an absolute performance gate.
