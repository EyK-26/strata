#!/bin/sh
# Redis connections opened by an API server with N wrapApi routes after one request per route (private Redis 6390).
cd /tmp/claude-0/s/584444167283/scratchpad/audit/perf/http
export BUN_OPTIONS=
N=${1:-200}
echo "redis clients before: $(redis-cli -p 6390 CLIENT LIST | wc -l)"
BENCH_SILENT=1 BENCH_MODE=wrapApi BENCH_AUTH=1 BENCH_ROUTES=$N BENCH_REDIS_URL=redis://localhost:6390 APP_KEY_PREFIX=strata:audit:perf:thr bun server-strata.ts > conns-server.log 2>&1 &
SPID=$!
sleep 3
PORT=$(grep -o 'PORT=[0-9]*' conns-server.log | cut -d= -f2)
echo "after boot: $(redis-cli -p 6390 CLIENT LIST | wc -l)"
bun -e "for (let i = 0; i < $N; i += 20) await Promise.all(Array.from({length: Math.min(20, $N - i)}, async (_, j) => { const r = await fetch('http://127.0.0.1:$PORT/api/r' + (i + j) + '/1', { headers: { authorization: 'Bearer token-1' } }); await r.arrayBuffer(); if (r.status !== 200) console.log(r.status); }));"
echo "after one request to each of $N routes: $(redis-cli -p 6390 CLIENT LIST | wc -l) clients; throttle keys: $(redis-cli -p 6390 --scan --pattern 'strata:audit:perf:thr*' | wc -l)"
redis-cli -p 6390 --scan --pattern 'strata:audit:perf:thr*' | head -2 | while read k; do echo "  $k = $(redis-cli -p 6390 GET $k)"; done
kill $SPID
sleep 0.5
echo "after server exit: $(redis-cli -p 6390 CLIENT LIST | wc -l)"
redis-cli -p 6390 FLUSHDB > /dev/null
