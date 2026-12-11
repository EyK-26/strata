// Standalone (not bun test, so NODE_ENV is whatever the shell sets): what the client sees when an error escapes.
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { createHttpKernel } from '/home/user/strata/src/bootstrap/httpKernel';
import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';

const deps = { container: new ServiceContainer(), cache: {} as never, storage: {} as never, invoke: (() => { throw new Error('no db'); }) as never };
const kernel = createHttpKernel(deps as never);
const routes = { '/report': { GET: kernel.wrapPublicDocument((async () => undefined) as never) } };
const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes: routes as never });
const r = await fetch(new URL('/report', server.url), { headers: { accept: 'text/html' } });
const body = await r.text();
const paths = [...new Set(body.match(/\/home\/user\/strata\/[\w/.-]+\.ts/g) ?? [])];
console.log(`NODE_ENV=${process.env.NODE_ENV ?? '(unset)'}: status ${r.status} ${r.headers.get('content-type')} csp=${r.headers.get('content-security-policy') ? 'yes' : 'no'} bodyBytes=${body.length} sourcePathsInBody=${paths.length} ${paths.slice(0, 3).join(' ')}`);
await server.stop(true);
