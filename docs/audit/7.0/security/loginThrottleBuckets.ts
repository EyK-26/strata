// Proves: the login throttle bucket is (tenant, method, route template, [IP, email]), so one
// attacker IP gets a fresh 5-attempt budget per login route and per tenant host for the SAME
// global account.
import { createMemoryLoginThrottleMiddleware } from '/home/user/strata/src/core/http/loginThrottleMiddleware';
import { runWithRequestMeta } from '/home/user/strata/src/core/http/requestMetaContext';
import { runWithTenant } from '/home/user/strata/src/core/tenant/tenantContext';

const throttle = createMemoryLoginThrottleMiddleware({ namespace: 'strata:audit:security', maxAttempts: 5, decaySeconds: 900 });
const attempt = async (route: string, tenant: number) => {
  const req = new Request(`http://t${tenant}.example${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'victim@example.com', password: 'guess' }) });
  return await runWithTenant({ id: tenant, slug: `t${tenant}` }, () => runWithRequestMeta({ ipAddress: '203.0.113.9', userAgent: null, routeTemplate: route }, () => throttle(req, async () => new Response('checked password', { status: 422 }))));
};
const tally: Record<string, number> = {};
for (const route of ['/login', '/api/v1/auth/login', '/api/auth/token']) for (const tenant of [1, 2, 3]) for (let i = 0; i < 10; i++) {
  const res = await attempt(route, tenant);
  if (res.status === 422) tally[`${route} tenant ${tenant}`] = (tally[`${route} tenant ${tenant}`] ?? 0) + 1;
}
console.log('password checks admitted per bucket:', tally);
console.log('total password guesses for victim@example.com from one IP in one window:', Object.values(tally).reduce((a, b) => a + b, 0), '(limit configured: 5)');
throttle.dispose();
