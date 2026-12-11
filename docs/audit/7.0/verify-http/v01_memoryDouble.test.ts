// Does double wrapping halve the limit in memory mode too? (no REDIS_URL)
import { test } from 'bun:test';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { CORE_CONFIG_TOKEN } from '/home/user/strata/src/bootstrap/config';
import { buildModuleRoutes } from '/home/user/strata/src/bootstrap/buildModuleRoutes';
import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';
import { resolveHttpResponsePolicy } from '/home/user/strata/src/bootstrap/providers/config';

test('memory mode double wrap', async () => {
  const container = new ServiceContainer();
  const values: Record<string, unknown> = { 'app.apiPrefix': '' };
  container.set(CORE_CONFIG_TOKEN, { get: (k: string) => values[k], has: (k: string) => k in values } as never);
  const policy = { ...resolveHttpResponsePolicy({ ...process.env, RATE_LIMIT_PER_MINUTE: '10' }), namespace: 'strata:audit:verify-http' };
  const deps = createMockDependencies(container, undefined, undefined, undefined, { responsePolicy: policy } as never);
  const routes = buildModuleRoutes(deps, { modules: [{ name: 'm', routes: ({ kernel }) => ({
    '/wrapped': { GET: kernel.wrap('api', async () => Response.json({})) },
    '/plain': { GET: async () => Response.json({}) },
  }) }] });
  const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes });
  try {
    for (const path of ['/wrapped', '/plain']) {
      const s: number[] = [];
      for (let i = 0; i < 12; i++) s.push((await fetch(new URL(path, server.url))).status);
      console.log(`memory mode, limit 10: ${path}: ${s.join(' ')}`);
    }
  } finally { await server.stop(true); }
});
