// Proof: client-supplied X-Request-Id is trusted verbatim; an empty one turns every kernel route into a 500.
import { test } from 'bun:test';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { buildModuleRoutes } from '/home/user/strata/src/bootstrap/buildModuleRoutes';
import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';
import { connect } from 'node:net';

function raw(port: number, head: string): Promise<string> {
  return new Promise((resolve) => {
    const s = connect(port, '127.0.0.1', () => s.write(head));
    let out = '';
    s.on('data', (d) => { out += d.toString(); if (out.includes('\r\n\r\n')) { s.destroy(); resolve(out); } });
  });
}

test('x-request-id', async () => {
  const deps = createMockDependencies(new ServiceContainer());
  const routes = buildModuleRoutes(deps, { modules: [{ name: 'm', routes: ({ kernel }) => ({
    '/ping': { GET: kernel.wrap('api', async () => Response.json({ ok: true })) },
  }) }] });
  const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes });
  try {
    const port = Number(server.url.port);
    const normal = await raw(port, 'GET /ping HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
    const empty = await raw(port, 'GET /ping HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Request-Id:\r\n\r\n');
    const long = await raw(port, `GET /ping HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Request-Id: ${'A'.repeat(8000)}\r\n\r\n`);
    console.log('no header      ->', normal.split('\r\n')[0]);
    console.log('empty header   ->', empty.split('\r\n')[0]);
    console.log('8000-char id   ->', long.split('\r\n')[0], 'echoed length', /x-request-id: (\S*)/i.exec(long)?.[1]?.length);
  } finally {
    await server.stop(true);
  }
});
