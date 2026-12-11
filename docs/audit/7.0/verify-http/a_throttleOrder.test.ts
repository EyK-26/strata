// Proof: rate limiting runs after authentication and the metadata DB phase, so 429s still cost DB work.
import { test } from 'bun:test';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { CORE_AUTH_TOKEN, CORE_CONFIG_TOKEN } from '/home/user/strata/src/bootstrap/config';
import { buildModuleRoutes } from '/home/user/strata/src/bootstrap/buildModuleRoutes';
import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';
import { resolveHttpResponsePolicy } from '/home/user/strata/src/bootstrap/providers/config';
import { AuthManager } from '/home/user/strata/src/core/auth/guard';
import { absentAuth } from '/home/user/strata/src/core/auth/authOutcome';

test('throttle after auth', async () => {
  const container = new ServiceContainer();
  container.set(CORE_CONFIG_TOKEN, { get: () => undefined, has: () => false } as never);
  let authLookups = 0;
  let invocations = 0;
  container.set(CORE_AUTH_TOKEN, new AuthManager({ authenticate: async () => { authLookups++; return absentAuth; } }));
  const policy = { ...resolveHttpResponsePolicy({ ...process.env, RATE_LIMIT_PER_MINUTE: '3' }) };
  const base = createMockDependencies(container, undefined, undefined, undefined, { responsePolicy: policy } as never);
  const deps = { ...base, invoke: ((envelope: unknown, work: unknown, options: unknown) => { invocations++; return (base.invoke as Function)(envelope, work, options); }) as typeof base.invoke };
  const routes = buildModuleRoutes(deps, { modules: [{ name: 'm', routes: () => ({ '/api/items': { GET: async () => Response.json([]) } }) }] });
  const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes });
  try {
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push((await fetch(new URL('/api/items', server.url))).status);
    console.log(`statuses: ${statuses.join(' ')}`);
    console.log(`auth lookups: ${authLookups}, persistence invocations: ${invocations} (for ${statuses.filter((s) => s === 429).length} throttled requests too)`);
  } finally {
    await server.stop(true);
  }
});
