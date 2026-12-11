#!/bin/sh
# Memory throttle (no REDIS_URL): distinct clients behind a trusted proxy within one minute.
cd /tmp/claude-0/s/584444167283/scratchpad/audit/perf/http
export BUN_OPTIONS=
BENCH_SILENT=1 TRUST_FORWARDED_FOR=true bun server-strata.ts > throttle-server.log 2>&1 &
SPID=$!
sleep 2.5
PORT=$(grep -o 'PORT=[0-9]*' throttle-server.log | cut -d= -f2)
bun -e "
  const url='http://127.0.0.1:$PORT/api/ping'; const statuses = new Map(); let first503 = -1;
  for (let i = 0; i < 10100; i += 50) {
    const batch = await Promise.all(Array.from({length:50}, (_, j) => fetch(url, { headers: { 'x-forwarded-for': '10.' + ((i+j)>>16 & 255) + '.' + ((i+j)>>8 & 255) + '.' + ((i+j) & 255) } }).then(async r => { await r.arrayBuffer(); return r.status; })));
    batch.forEach((s, j) => { statuses.set(s, (statuses.get(s) ?? 0) + 1); if (s === 503 && first503 < 0) first503 = i + j; });
  }
  const again = await fetch(url, { headers: { 'x-forwarded-for': '192.168.1.1' } });
  console.log('statuses for 10100 distinct client IPs:', JSON.stringify(Object.fromEntries(statuses)), 'first 503 at client #', first503, '| new client afterwards:', again.status, await again.text());
"
kill $SPID
