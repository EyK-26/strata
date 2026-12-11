// Proof: throttle buckets are keyed by route template, so each login endpoint has its own budget.
import { test } from 'bun:test';
import { createMockDependencies } from '/home/user/strata/tests/unit/testHelpers';
import { ServiceContainer } from '/home/user/strata/src/bootstrap/contracts';
import { buildModuleRoutes } from '/home/user/strata/src/bootstrap/buildModuleRoutes';
import { createWebServer } from '/home/user/strata/src/bootstrap/web/server';
import { resolveHttpResponsePolicy } from '/home/user/strata/src/bootstrap/providers/config';

test('login budget per route', async () => {
  const policy = { ...resolveHttpResponsePolicy({ ...process.env, APP_ENV: 'production', CORS_ALLOWED_ORIGINS: 'https://app.example' }), namespace: 'strata:audit:verify-http' };
  const deps = createMockDependencies(new ServiceContainer(), undefined, undefined, undefined, { responsePolicy: policy } as never);
  const fail = async () => Response.json({ error: 'bad credentials' }, { status: 401 });
  const routes = buildModuleRoutes(deps, { modules: [{ name: 'auth', routes: ({ kernel }) => ({
    '/api/v1/auth/login': { POST: kernel.wrapLogin(fail), GET: async () => Response.json({}) },
    '/api/v1/auth/token': { POST: kernel.wrapLogin(fail) },
    '/api/v1/auth/two-factor-challenge': { POST: kernel.wrapLogin(fail) },
  }) }] });
  const server = createWebServer({ port: 0, native: { hostname: '127.0.0.1' }, routes });
  try {
    const csrf = await fetch(new URL('/api/v1/auth/login', server.url));
    const cookie = csrf.headers.getSetCookie()[0]!.split(';')[0]!;
    const token = decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1));
    let attempts = 0;
    const out: string[] = [];
    for (const path of ['/api/v1/auth/login', '/api/v1/auth/token', '/api/v1/auth/two-factor-challenge']) {
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) {
        const r = await fetch(new URL(path, server.url), { method: 'POST', headers: { cookie, 'x-csrf-token': token, origin: server.url.origin, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'victim@example.com', password: `guess${attempts}` }) });
        statuses.push(r.status);
        if (r.status === 401) attempts++;
      }
      out.push(`${path}: ${statuses.join(' ')}`);
    }
    console.log(`login limit ${policy.loginRateLimit.maxAttempts}/${policy.loginRateLimit.decaySeconds}s for one IP+email`);
    console.log(out.join('\n'));
    console.log(`password guesses that reached the handler: ${attempts}`);
  } finally {
    await server.stop(true);
  }
});
