// Observe: what happens to handler work when the client disconnects mid-request.
import { test } from 'bun:test';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { buildModuleRoutes } from '/home/user/strata/src/bootstrap/buildModuleRoutes';
import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';

test('client disconnect', async () => {
  const deps = createMockDependencies(new ServiceContainer());
  const log: string[] = [];
  const routes = buildModuleRoutes(deps, { modules: [{ name: 'm', routes: ({ kernel }) => ({
    '/slow': { GET: kernel.wrap('api', async (request: Request, ports: { database: { execute(s: unknown): Promise<unknown> } }) => {
      log.push(`handler start signal.aborted=${request.signal.aborted}`);
      await Bun.sleep(400);
      log.push(`after sleep signal.aborted=${request.signal.aborted}`);
      try {
        await ports.database.execute({ text: 'select 1 as one', params: [] });
        log.push('db query after disconnect: succeeded');
      } catch (error) {
        log.push(`db query after disconnect: ${(error as Error).message}`);
      }
      return Response.json({ done: true });
    }) },
  }) }] });
  const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes });
  try {
    const controller = new AbortController();
    const pending = fetch(new URL('/slow', server.url), { signal: controller.signal }).catch((e) => `client: ${e.name}`);
    await Bun.sleep(100);
    controller.abort();
    console.log(await pending);
    await Bun.sleep(700);
    console.log(log.join('\n'));
  } finally {
    await server.stop(true);
  }
});
