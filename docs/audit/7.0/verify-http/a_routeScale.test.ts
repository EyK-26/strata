// Measure: route compilation and wrapping cost with thousands of routes.
import { test } from 'bun:test';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { buildModuleRoutes } from '/home/user/strata/src/bootstrap/buildModuleRoutes';
import { compileRoutePlan } from '/home/user/strata/src/bootstrap/routeCompiler';
import { composeRouteMaps } from '/home/user/strata/src/bootstrap/routePlan';

const ms = (t: number) => `${Math.round(performance.now() - t)}ms`;

test('route scale', async () => {
  for (const n of [1000, 2000, 4000, 8000]) {
    const raw: Record<string, unknown> = {};
    for (let i = 0; i < n; i++) raw[`/m${i % 50}/r${i}/:id`] = { GET: () => new Response('x'), POST: () => new Response('y') };
    let t = performance.now();
    compileRoutePlan([{ name: 'a', routes: raw }]);
    const compile = ms(t);
    const deps = createMockDependencies(new ServiceContainer());
    t = performance.now();
    const heapBefore = process.memoryUsage().heapUsed;
    const built = buildModuleRoutes(deps, { modules: [{ name: 'm', routes: ({ kernel }) => {
      const out: Record<string, unknown> = {};
      for (let i = 0; i < n; i++) out[`/m${i % 50}/r${i}/:id`] = { GET: kernel.wrapApi(async () => new Response('x')), POST: kernel.wrapApi(async () => new Response('y')) };
      return out;
    } }] });
    const build = ms(t);
    t = performance.now();
    composeRouteMaps(composeRouteMaps(built), {});
    const compose = ms(t);
    Bun.gc(true);
    console.log(`${n} paths (${2 * n} ops): compileRoutePlan=${compile} buildModuleRoutes+wrapApi=${build} two extra composeRouteMaps=${compose} heap+${Math.round((process.memoryUsage().heapUsed - heapBefore) / 1e6)}MB`);
  }
});
