// Proof: the in-memory throttle fails closed (503) for every new client once 10,000 identities are tracked.
import { test } from 'bun:test';
import { createMemoryThrottleMiddleware } from '/home/user/strata/src/core/http/memoryThrottleMiddleware';
import { runWithRequestMeta, currentRequestMeta } from '/home/user/strata/src/core/http/requestMetaContext';

test('memory throttle saturation', async () => {
  const throttle = createMemoryThrottleMiddleware({ maxAttempts: 120, decaySeconds: 60 });
  const call = (ip: string) =>
    runWithRequestMeta({ ...currentRequestMeta(), ipAddress: ip, routeTemplate: '/api/things' }, () =>
      throttle(new Request('http://x/api/things'), async () => new Response('ok')),
    );
  const t0 = performance.now();
  for (let i = 0; i < 10_000; i++) {
    await call(`2001:db8::${i.toString(16)}`); // one attacker /64, rotating addresses
  }
  const legit = await call('198.51.100.7');
  console.log(`after 10,000 rotating IPv6 addresses in ${Math.round(performance.now() - t0)}ms: new legitimate client gets ${legit.status} ${await legit.text()}`);
  console.log('stats', JSON.stringify(throttle.stats()));
  throttle.dispose();
});
