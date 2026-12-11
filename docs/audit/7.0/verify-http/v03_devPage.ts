// What Bun's development error page contains when an error escapes the kernel (NODE_ENV unset).
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { createHttpKernel } from '/home/user/strata/src/bootstrap/httpKernel';
import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';
const deps = { container: new ServiceContainer(), cache: {} as never, storage: {} as never, invoke: (() => { throw new Error('no db'); }) as never };
const kernel = createHttpKernel(deps as never);
const routes = { '/report': { GET: kernel.wrapPublicDocument((async () => undefined) as never) } };
const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes: routes as never });
const r = await fetch(new URL('/report', server.url));
const body = await r.text();
console.log('status', r.status, 'type', r.headers.get('content-type'), 'NODE_ENV', process.env.NODE_ENV ?? '(unset)');
console.log('mentions "headers.set(\'x-request-id\'":', body.includes("x-request-id"), '| contains "evaluating":', body.includes('evaluating'));
const m = body.match(/"sourceLines"|source_lines|sourceLine|"lines"/g);
console.log('source-line markers:', m ? [...new Set(m)].join(',') : 'none');
await server.stop(true);
