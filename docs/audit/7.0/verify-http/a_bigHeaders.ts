import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';
import { connect } from 'node:net';
const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes: { '/q': { GET: (r: Request) => Response.json({ len: r.url.length }) } } as never });
function raw(head: string): Promise<string> {
  return new Promise((resolve) => { const s = connect(Number(server.url.port), '127.0.0.1', () => s.write(head)); let out = ''; s.on('data', (d) => { out += d; }); s.on('close', () => resolve(out.split('\r\n')[0] || '(closed, no response)')); s.on('error', () => resolve('(reset)')); setTimeout(() => s.destroy(), 2000); });
}
for (const kb of [8, 15, 17, 64, 1024]) {
  console.log(`query ${kb}KB:`, await raw(`GET /q?x=${'a'.repeat(kb * 1024)} HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n`));
}
console.log('header 64KB:', await raw(`GET /q HTTP/1.1\r\nHost: a\r\nX-Big: ${'a'.repeat(65536)}\r\nConnection: close\r\n\r\n`));
console.log('2000 headers:', await raw(`GET /q HTTP/1.1\r\nHost: a\r\n${Array.from({ length: 2000 }, (_, i) => `X-H${i}: v`).join('\r\n')}\r\nConnection: close\r\n\r\n`));
await server.stop(true);
