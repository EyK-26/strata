// Measure: per-request framework overhead of the composed stack (in-process, no network).
import { test } from 'bun:test';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { buildModuleRoutes } from '/home/user/strata/src/bootstrap/buildModuleRoutes';
import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';
import { appLogger } from '/home/user/strata/src/core/logging/logger';

async function bench(url: URL, n: number, concurrency: number) {
  let done = 0;
  const t = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (done < n) { done++; const r = await fetch(url); await r.arrayBuffer(); }
  }));
  return Math.round(n / ((performance.now() - t) / 1000));
}

test('overhead', async () => {
  const deps = createMockDependencies(new ServiceContainer());
  const routes = buildModuleRoutes(deps, { modules: [{ name: 'm', routes: ({ kernel }) => ({
    '/composed': { GET: kernel.wrap('api', async () => Response.json({ ok: true })) },
  }) }] });
  const composed = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes });
  const raw = Bun.serve({ port: 0, hostname: '127.0.0.1', routes: { '/raw': () => Response.json({ ok: true }) } });
  const originalWrite = process.stdout.write.bind(process.stdout);
  try {
    // silence per-request info logs during the benchmark
    (process.stdout as { write: unknown }).write = () => true;
    await bench(new URL('/raw', raw.url), 2000, 32);
    await bench(new URL('/composed', composed.url), 2000, 32);
    const rawRps = await bench(new URL('/raw', raw.url), 20000, 32);
    const composedRps = await bench(new URL('/composed', composed.url), 20000, 32);
    (process.stdout as { write: unknown }).write = originalWrite;
    console.log(`raw Bun route: ${rawRps} req/s; framework api route (sqlite in-memory persistence, no queries in handler): ${composedRps} req/s`);
  } finally {
    (process.stdout as { write: unknown }).write = originalWrite;
    await composed.stop(true);
    raw.stop(true);
  }
}, 120_000);
