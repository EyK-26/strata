// Proof: generated OpenAPI security is guessed from path names, not from the route's actual middleware.
import { test } from 'bun:test';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { buildModuleRoutes } from '/home/user/strata/src/bootstrap/buildModuleRoutes';
import { getRouteInventory } from '/home/user/strata/src/bootstrap/routePlan';
import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';
import { generateOpenApiSpec } from '/home/user/strata/src/core/openapi/generator';

test('openapi security vs behaviour', async () => {
  const deps = createMockDependencies(new ServiceContainer());
  const ok = async () => Response.json({ ok: true });
  const routes = buildModuleRoutes(deps, { modules: [{ name: 'm', routes: ({ kernel }) => ({
    '/invoices': { GET: kernel.wrapApi(ok) },
    '/projects': { GET: kernel.wrapApi(ok) },
    '/newsletter': { POST: kernel.wrap('api', ok) },
  }) }] });
  const inventory = getRouteInventory(routes);
  console.log('inventory middleware:', inventory.map((r) => `${r.method} ${r.path} [${r.middleware}]`).join('; '));
  const spec = generateOpenApiSpec(inventory, { appName: 'A', appUrl: 'http://x', apiPrefix: '/api/v1', sdkClassName: 'C' });
  const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes });
  try {
    for (const [path, method] of [['/invoices', 'get'], ['/projects', 'get'], ['/newsletter', 'post']] as const) {
      const op = spec.paths[path]?.[method] as { security?: unknown; responses: Record<string, unknown> };
      const init: RequestInit = method === 'post' ? { method: 'POST' } : {};
      const r = await fetch(new URL(path, server.url), init);
      console.log(`${method.toUpperCase()} ${path}: spec security=${JSON.stringify(op.security ?? 'none')} responses=${Object.keys(op.responses).join(',')} | actual anonymous status=${r.status}`);
    }
  } finally {
    await server.stop(true);
  }
});
