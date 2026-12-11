// Measure: native route matching and server construction with many routes.
import { test } from 'bun:test';
import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';

async function bench(urls: URL[], n: number) {
  let i = 0;
  const t = performance.now();
  await Promise.all(Array.from({ length: 32 }, async () => { while (i < n) { const u = urls[i++ % urls.length]!; await (await fetch(u)).arrayBuffer(); } }));
  return Math.round(n / ((performance.now() - t) / 1000));
}

test('match scale', async () => {
  for (const count of [10, 10000]) {
    const routes: Record<string, unknown> = {};
    for (let i = 0; i < count; i++) routes[`/m${i % 100}/r${i}/:id`] = { GET: () => new Response('x'), POST: () => new Response('y') };
    const t = performance.now();
    const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes: routes as never });
    const start = Math.round(performance.now() - t);
    const urls = Array.from({ length: 200 }, (_, k) => new URL(`/m${(k * 37 % count) % 100}/r${(k * 37) % count}/42`, server.url));
    await bench(urls, 2000);
    const rps = await bench(urls, 20000);
    console.log(`${count} paths: createWebServer ${start}ms, ${rps} req/s`);
    await server.stop(true);
  }
}, 120_000);
