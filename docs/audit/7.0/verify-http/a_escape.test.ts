// Proof: a handler that forgets to return a Response escapes the framework error boundary.
import { test } from 'bun:test';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { buildWebModuleRoutes } from '/home/user/strata/src/bootstrap/buildWebModuleRoutes';
import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';

test('error boundary escape', async () => {
  const deps = createMockDependencies(new ServiceContainer());
  const routes = buildWebModuleRoutes(deps, { modules: [{ name: 'm', webRoutes: ({ kernel }) => ({
    // A JS/any-typed handler that misses a return on one branch.
    '/tasks/:id': { GET: kernel.wrapWebPublicRead((async (request: Request) => { if (new URL(request.url).searchParams.has('ok')) return Response.json({ ok: true }); }) as never, { allowAnonymous: true }) },
  }) }] });
  const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes });
  try {
    const r = await fetch(new URL('/tasks/1', server.url), { headers: { accept: 'text/html' } });
    const body = await r.text();
    console.log(`NODE_ENV=${process.env.NODE_ENV ?? '(unset)'} APP_ENV=${process.env.APP_ENV}: status ${r.status}, content-type ${r.headers.get('content-type')}, x-request-id=${r.headers.get('x-request-id') ?? '-'}, csp=${r.headers.get('content-security-policy') ? 'yes' : 'no'}`);
    const leaks = [...new Set(body.match(/\/home\/user\/strata\/[\w/.-]+\.ts/g) ?? [])].slice(0, 4);
    console.log(`body length ${body.length}; repository source paths in body: ${leaks.length ? leaks.join(', ') : 'none'}; mentions TypeError: ${/TypeError/.test(body)}`);
  } finally {
    await server.stop(true);
  }
});
