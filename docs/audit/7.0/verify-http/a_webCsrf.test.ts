// Proof: web module routes get no CSRF unless each handler picks a wrapWeb* wrapper;
// the same cross-site cookie POST is rejected on an API module route.
import { test } from 'bun:test';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { CORE_AUTH_TOKEN } from '/home/user/strata/src/bootstrap/config';
import { buildModuleRoutes } from '/home/user/strata/src/bootstrap/buildModuleRoutes';
import { buildWebModuleRoutes } from '/home/user/strata/src/bootstrap/buildWebModuleRoutes';
import { composeRouteMaps } from '/home/user/strata/src/bootstrap/routePlan';
import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';
import { AuthManager } from '/home/user/strata/src/core/auth/guard';
import { authenticatedAuth, absentAuth } from '/home/user/strata/src/core/auth/authOutcome';

test('web module routes have no default CSRF', async () => {
  const container = new ServiceContainer();
  // A session-cookie guard: cookie sid=alice authenticates user 1 as a cookie session.
  container.set(CORE_AUTH_TOKEN, new AuthManager({
    authenticate: (request: Request) =>
      request.headers.get('cookie')?.includes('sid=alice')
        ? authenticatedAuth({ id: 1, role: 'member', isActive: true } as never, 'session')
        : absentAuth,
  }));
  const deps = createMockDependencies(container);
  const deleteAccount = async (_r: Request, ports: { established: { auth: { user: { id: number } | null } } }) =>
    Response.json({ deletedFor: ports.established.auth.user?.id ?? null });
  const web = buildWebModuleRoutes(deps, { modules: [{ name: 'w', webRoutes: ({ kernel }) => ({
    '/settings/plain': { POST: deleteAccount },
    '/settings/authenticated': { POST: kernel.wrapAuthenticated(deleteAccount) },
    '/settings/policy-like': { POST: kernel.wrapVerified(deleteAccount) },
    '/settings/web': { POST: kernel.wrapWebAuthenticated(deleteAccount) },
  }) }] });
  const api = buildModuleRoutes(deps, { modules: [{ name: 'a', routes: ({ kernel }) => ({
    '/api/settings/authenticated': { POST: kernel.wrapAuthenticated(deleteAccount) },
  }) }] });
  const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes: composeRouteMaps(web, api) });
  try {
    for (const path of ['/settings/plain', '/settings/authenticated', '/settings/policy-like', '/settings/web', '/api/settings/authenticated']) {
      const r = await fetch(new URL(path, server.url), {
        method: 'POST',
        headers: { cookie: 'sid=alice', origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
        body: 'confirm=1',
      });
      console.log(`cross-site cookie POST ${path} -> ${r.status} ${(await r.text()).replace(/\s+/g, " ").slice(0, 90)}`);
    }
  } finally {
    await server.stop(true);
  }
});
