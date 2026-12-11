#!/bin/sh
# 50,000 requests in 5 batches against one Strata server; heap after each batch.
cd /tmp/claude-0/s/584444167283/scratchpad/audit/perf/http
export BUN_OPTIONS=
BENCH_SILENT=1 bun server-strata.ts > heap-server.log 2>&1 &
sleep 2.5
PORT=$(grep -o 'PORT=[0-9]*' heap-server.log | cut -d= -f2)
echo "start: $(curl -s http://127.0.0.1:$PORT/api/heap)"
for b in 1 2 3 4 5 6 7 8 9 10; do
  bun -e "
    const url='http://127.0.0.1:$PORT/api/ping'; let n=0; const total=10000;
    await Promise.all(Array.from({length:32}, async()=>{ while(n<total){ n++; const r=await fetch(url); await r.arrayBuffer(); } }));
  "
  echo "after $((b*10000)) requests: $(curl -s http://127.0.0.1:$PORT/api/heap)"
done
kill %1
