#!/bin/sh
# Requests allowed per minute on one route with RATE_LIMIT_PER_MINUTE=10 and the Redis throttle, module route vs module route + wrapApi.
cd /tmp/claude-0/s/584444167283/scratchpad/audit/perf/http
export BUN_OPTIONS=
for MODE in module wrapApi; do
  redis-cli -p 6390 FLUSHDB > /dev/null
  BENCH_SILENT=1 BENCH_MODE=$MODE BENCH_AUTH=1 BENCH_ROUTES=10 BENCH_RATE=10 BENCH_REDIS_URL=redis://localhost:6390 APP_KEY_PREFIX=strata:audit:perf:rd bun server-strata.ts > rd-server.log 2>&1 &
  SPID=$!
  for i in $(seq 1 50); do grep -q PORT= rd-server.log && break; sleep 0.1; done
  PORT=$(grep -o 'PORT=[0-9]*' rd-server.log | cut -d= -f2)
  R=$(bun -e "const s=[]; for (let i=0;i<12;i++){ const r = await fetch('http://127.0.0.1:$PORT/api/r1/1', { headers: { authorization: 'Bearer token-1' } }); await r.arrayBuffer(); s.push(r.status);} console.log(s.join(','))")
  K=$(redis-cli -p 6390 --scan --pattern 'strata:audit:perf:rd*' | head -1)
  echo "$MODE: statuses=$R counter=$(redis-cli -p 6390 GET "$K")"
  kill $SPID; sleep 0.3
done
redis-cli -p 6390 FLUSHDB > /dev/null
