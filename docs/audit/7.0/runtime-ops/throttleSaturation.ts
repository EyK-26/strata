// Proof: the in-memory API throttle (used whenever REDIS_URL is empty) returns 503 to every
// new client once 10,000 identities are tracked in the window.
import { createMemoryThrottleMiddleware } from '/home/user/strata/src/core/http/memoryThrottleMiddleware.ts';
const mw = createMemoryThrottleMiddleware({ namespace: 'audit', trustForwardedFor: true, maxAttempts: 120, decaySeconds: 60 });
const next = async () => new Response('ok');
const statuses: Record<number, number> = {};
for (let i = 0; i < 10050; i++) {
	const ip = `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
	const r = await mw(new Request('http://app.test/api/v1/orders', { headers: { 'x-forwarded-for': ip } }), next);
	statuses[r.status] = (statuses[r.status] ?? 0) + 1;
}
console.log('10,050 distinct clients, one request each, within one minute:', JSON.stringify(statuses));
