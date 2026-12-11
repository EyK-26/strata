// Observe: headers on framework-served static assets and transport fallbacks vs kernel routes.
import { test } from 'bun:test';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { buildModuleRoutes } from '/home/user/strata/src/bootstrap/buildModuleRoutes';
import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';

test('asset headers', async () => {
  const deps = createMockDependencies(new ServiceContainer());
  const routes = buildModuleRoutes(deps, { modules: [{ name: 'm', routes: ({ kernel }) => ({
    '/api/ping': { GET: kernel.wrap('api', async () => Response.json({ ok: true })) },
  }) }] });
  const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes, publicDir: '/tmp/claude-0/s/584444167283/scratchpad/audit/verify-http/public' });
  try {
    for (const path of ['/api/ping', '/assets/app.css', '/assets/missing.css', '/nope', '/assets/%2e%2e/%2e%2e/etc/passwd']) {
      const r = await fetch(new URL(path, server.url));
      const h = (n: string) => r.headers.get(n) ?? '-';
      console.log(`${path} -> ${r.status} nosniff=${h('x-content-type-options')} csp=${h('content-security-policy').slice(0, 20)} xfo=${h('x-frame-options')} reqid=${h('x-request-id') !== '-' ? 'yes' : 'no'} cache-control=${h('cache-control')} etag=${h('etag')} last-modified=${h('last-modified')}`);
      await r.arrayBuffer();
    }
  } finally {
    await server.stop(true);
  }
});
