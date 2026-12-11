const spec = process.argv[2]!; const r0 = process.memoryUsage().rss; const t = performance.now(); await import(spec);
console.log(JSON.stringify({ ms: performance.now() - t, rssMB: (process.memoryUsage().rss - r0) / 1048576 }));
