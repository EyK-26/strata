// Proof: client IP resolution has no trusted-proxy list or hop count.
import { test } from 'bun:test';
import { readClientIp } from '/home/user/strata/src/core/http/clientIp';
import { createMemoryThrottleMiddleware } from '/home/user/strata/src/core/http/memoryThrottleMiddleware';
import { runWithRequestMeta, currentRequestMeta } from '/home/user/strata/src/core/http/requestMetaContext';

test('client ip', async () => {
  const trust = { TRUST_FORWARDED_FOR: 'true' };
  const viaCdn = new Request('http://x/', { headers: { 'x-forwarded-for': '203.0.113.5, 104.16.0.1' } });
  const viaCdn2 = new Request('http://x/', { headers: { 'x-forwarded-for': '198.51.100.9, 104.16.0.1' } });
  await runWithRequestMeta({ ...currentRequestMeta(), ipAddress: '10.0.0.2' }, async () => {
    console.log(`client 203.0.113.5 via CDN edge 104.16.0.1 then LB 10.0.0.2 -> ${readClientIp(viaCdn, trust)}`);
    console.log(`client 198.51.100.9 via same edge                     -> ${readClientIp(viaCdn2, trust)}`);
  });
  // Direct connection to the backend with TRUST_FORWARDED_FOR=true: spoofed header rotates buckets.
  const throttle = createMemoryThrottleMiddleware({ maxAttempts: 3, decaySeconds: 60, trustForwardedFor: true });
  const statuses: number[] = [];
  for (let i = 0; i < 10; i++) {
    const r = await runWithRequestMeta({ ...currentRequestMeta(), ipAddress: '203.0.113.66', routeTemplate: '/login' }, () =>
      throttle(new Request('http://x/login', { method: 'POST', headers: { 'x-forwarded-for': `198.18.${i}.1` } }), async () => new Response('ok')));
    statuses.push(r.status);
  }
  console.log(`one direct peer 203.0.113.66, limit 3, 10 requests with rotating X-Forwarded-For: ${statuses.join(' ')}`);
  throttle.dispose();
});
