// Observe: anonymous API GETs mint a CSRF cookie on every response (no cookie sent back).
import { test } from 'bun:test';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { buildModuleRoutes } from '/home/user/strata/src/bootstrap/buildModuleRoutes';
import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';

test('csrf cookie on public GET', async () => {
  const deps = createMockDependencies(new ServiceContainer());
  const routes = buildModuleRoutes(deps, { modules: [{ name: 'm', routes: ({ kernel }) => ({
    '/api/careers': { GET: kernel.wrapPublicRead(async () => Response.json([{ id: 1 }]), { allowAnonymous: true }) },
  }) }] });
  const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes });
  try {
    const cookies = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const r = await fetch(new URL('/api/careers', server.url));
      const c = r.headers.getSetCookie();
      c.forEach((v) => cookies.add(v.split(';')[0]!));
      if (i === 0) console.log(`GET /api/careers -> ${r.status}; set-cookie: ${c.map((v) => v.replace(/=[^;]+/, '=<token>')).join(' | ')}; cache-control: ${r.headers.get('cache-control')}`);
    }
    console.log(`3 anonymous GETs -> ${cookies.size} distinct CSRF tokens minted`);
  } finally {
    await server.stop(true);
  }
});
