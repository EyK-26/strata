// Observe: a slow handler vs Bun's default idle timeout, and whether the framework sets any deadline.
import { test } from 'bun:test';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { buildModuleRoutes } from '/home/user/strata/src/bootstrap/buildModuleRoutes';
import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';

test('slow handler', async () => {
  const deps = createMockDependencies(new ServiceContainer());
  const log: string[] = [];
  const t0 = performance.now();
  const routes = buildModuleRoutes(deps, { modules: [{ name: 'm', routes: ({ kernel }) => ({
    '/report': { GET: kernel.wrap('api', async (request: Request) => {
      request.signal.addEventListener('abort', () => log.push(`request signal aborted at ${Math.round((performance.now() - t0) / 1000)}s`));
      await Bun.sleep(14_000);
      log.push(`handler finished at ${Math.round((performance.now() - t0) / 1000)}s`);
      return Response.json({ ok: true });
    }) },
  }) }] });
  const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes });
  try {
    const result = await fetch(new URL('/report', server.url)).then((r) => `status ${r.status}`, (e) => `client error: ${e.message}`);
    console.log(`client after ${Math.round((performance.now() - t0) / 1000)}s: ${result}`);
    await Bun.sleep(1000);
    console.log(log.join('\n'));
  } finally {
    await server.stop(true);
  }
}, 60_000);
