// Proof: one Redis connection per wrapped route, and scaffold-style routes count twice.
import { test, expect } from 'bun:test';
import { RedisClient } from 'bun';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { CORE_CONFIG_TOKEN } from '/home/user/strata/src/bootstrap/config';
import { buildModuleRoutes } from '/home/user/strata/src/bootstrap/buildModuleRoutes';
import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';
import { resolveHttpResponsePolicy } from '/home/user/strata/src/bootstrap/providers/config';

const NS = 'strata:audit:verify-http';

import { readdirSync, readlinkSync, readFileSync } from 'node:fs';
function redisSockets(): number {
  const inodes = new Set<string>();
  for (const fd of readdirSync('/proc/self/fd')) {
    try { const m = /socket:\[(\d+)\]/.exec(readlinkSync(`/proc/self/fd/${fd}`)); if (m) inodes.add(m[1]!); } catch {}
  }
  let n = 0;
  for (const file of ['/proc/net/tcp']) {
    for (const line of readFileSync(file, 'utf8').split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) continue;
      const port = parseInt(cols[2]!.split(':')[1]!, 16);
      if (port === 6379 && cols[3] === '01' && inodes.has(cols[9]!)) n++;
    }
  }
  return n;
}

test('redis throttle: connections per route and double counting', async () => {
  const container = new ServiceContainer();
  const values: Record<string, unknown> = { 'cache.redisUrl': 'redis://localhost:6379', 'app.apiPrefix': '' };
  container.set(CORE_CONFIG_TOKEN, { get: (k: string) => values[k], has: (k: string) => k in values } as never);
  const policy = { ...resolveHttpResponsePolicy({ ...process.env, RATE_LIMIT_PER_MINUTE: '10' }), namespace: NS };
  const deps = createMockDependencies(container, undefined, undefined, undefined, { responsePolicy: policy } as never);
  const ROUTES = 40;
  const routes = buildModuleRoutes(deps, {
    modules: [{
      name: 'm',
      routes: ({ kernel }) => Object.fromEntries(
        Array.from({ length: ROUTES }, (_, i) => [`/r${i}`, { GET: kernel.wrap('api', async () => Response.json({ i })) }]),
      ),
    }],
  });
  const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes });
  const admin = new RedisClient('redis://localhost:6379');
  try {
    const before = redisSockets();
    for (let i = 0; i < ROUTES; i++) {
      const r = await fetch(new URL(`/r${i}`, server.url));
      expect(r.status).toBe(200);
    }
    const after = redisSockets();
    console.log(`redis sockets owned by this process: before=${before} after hitting ${ROUTES} routes once=${after}`);

    // double counting: hit /r0 more; limit is 10/min
    const keys = (await admin.send('KEYS', [`${NS}:throttle:*`])) as string[];
    const counts = await Promise.all(keys.map((k) => admin.send('GET', [k])));
    console.log(`after 1 request per route: ${keys.length} keys, counter values = ${[...new Set(counts)].join(',')}`);
    const statuses: number[] = [];
    for (let i = 0; i < 9; i++) statuses.push((await fetch(new URL('/r0', server.url))).status);
    console.log(`next 9 requests to /r0 (limit 10/min, 1 already made): ${statuses.join(' ')}`);
  } finally {
    const keys = (await admin.send('KEYS', [`${NS}:*`])) as string[];
    if (keys.length) await admin.send('DEL', keys);
    admin.close();
    await server.stop(true);
  }
});
