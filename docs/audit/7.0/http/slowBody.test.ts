// Proof: no request deadline; a body trickled below the idle timeout holds the request open indefinitely.
import { test } from 'bun:test';
import { connect } from 'node:net';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { buildModuleRoutes } from '/home/user/strata/src/bootstrap/buildModuleRoutes';
import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';

test('slow body', async () => {
  const deps = createMockDependencies(new ServiceContainer());
  let active = 0;
  const routes = {
    '/echo': { POST: async (request: Request) => { active++; try { return Response.json({ len: (await request.text()).length }); } finally { active--; } } },
  };
  const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes });
  try {
    const socket = connect(Number(server.url.port), '127.0.0.1');
    let closedAt: number | undefined;
    let response = '';
    let firstDataAt: number | undefined;
    socket.on('data', (d) => { firstDataAt ??= performance.now(); response += d.toString(); });
    socket.on('close', () => { closedAt = performance.now(); });
    await new Promise((r) => socket.once('connect', r));
    const start = performance.now();
    socket.write(`POST /echo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: text/plain\r\nX-CSRF-Token: x\r\nContent-Length: 1000\r\n\r\n`);
    for (let i = 0; i < 10; i++) { // 10 x 4s = 40s, well beyond Bun's 10s default idle timeout
      await Bun.sleep(4000);
      if (closedAt) break;
      socket.write('a');
    }
    console.log(`first response byte at ${firstDataAt ? Math.round((firstDataAt - start) / 1000) + 's' : 'never'}: ${response.split('\r\n')[0]}`);
    console.log(`after ${Math.round((performance.now() - start) / 1000)}s: socket closed=${closedAt !== undefined} handlersActive=${active} responseBytes=${response.length}`);
    socket.destroy();
  } finally {
    await server.stop(true);
  }
}, 60_000);
