// Proof: the compiler/OpenAPI say a callable route accepts every method; the server only routes GET.
import { test } from 'bun:test';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { buildModuleRoutes } from '/home/user/strata/src/bootstrap/buildModuleRoutes';
import { getRouteInventory } from '/home/user/strata/src/bootstrap/routePlan';
import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';
import { generateOpenApiSpec } from '/home/user/strata/src/core/openapi/generator';

test('callable route methods', async () => {
  const deps = createMockDependencies(new ServiceContainer());
  const routes = buildModuleRoutes(deps, {
    modules: [{ name: 'm', routes: () => ({
      '/callable': async (request: Request) => Response.json({ method: request.method }),
      '/map': { GET: async () => Response.json({ ok: true }) },
    }) }],
  });
  const inventory = getRouteInventory(routes);
  console.log('inventory:', inventory.map((r) => `${r.method} ${r.path}`).join(', '));
  const spec = generateOpenApiSpec(inventory);
  console.log('openapi /callable methods:', Object.keys(spec.paths['/callable'] ?? {}).join(','));
  const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes });
  try {
    for (const [path, method] of [['/callable', 'GET'], ['/callable', 'HEAD'], ['/callable', 'DELETE'], ['/callable', 'PUT'], ['/map', 'DELETE'], ['/map', 'HEAD']] as const) {
      const r = await fetch(new URL(path, server.url), { method });
      const body = method === 'HEAD' ? '' : (await r.text()).slice(0, 60).replace(/\s+/g, ' ');
      console.log(`${method} ${path} -> ${r.status} ${r.headers.get('content-type')} allow=${r.headers.get('allow')} ${body}`);
    }
  } finally {
    await server.stop(true);
  }
});
