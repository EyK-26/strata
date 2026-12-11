// The API throttle runs after authentication (HTTP-04) and keys by user when authenticated,
// by IP otherwise (throttleMiddleware.ts:38-50). For Basic auth, a wrong password is counted in the
// IP bucket, a right one in a fresh user bucket: once the IP bucket is exhausted, every further
// guess is still verified and the 429/200 difference reveals the right password.
import { createMemoryThrottleMiddleware } from '/home/user/strata/src/core/http/memoryThrottleMiddleware';
import { runWithAuthUser } from '/home/user/strata/src/core/auth/authContext';
import { runWithRequestMeta } from '/home/user/strata/src/core/http/requestMetaContext';
const throttle = createMemoryThrottleMiddleware({ namespace: 'strata:audit:verify-security', maxAttempts: 3, decaySeconds: 60 });
let passwordChecks = 0;
const attempt = async (password: string) => {
  passwordChecks++; // BasicAuthGuard verified the password before the throttle ran
  const user = password === 'correct' ? { id: 42, role: 'member' } : null;
  return await runWithAuthUser(user, () => runWithRequestMeta({ ipAddress: '203.0.113.9', userAgent: null, routeTemplate: '/api/v1/things' },
    () => throttle(new Request('http://app.test/api/v1/things'), async () => new Response(user ? 'ok' : 'unauthorized', { status: user ? 200 : 401 }))));
};
const statuses: number[] = [];
for (const guess of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'correct']) statuses.push((await attempt(guess)).status);
console.log('statuses for 7 wrong guesses then the right one:', statuses.join(' '));
console.log('password verifications performed:', passwordChecks, '(API limit 3/min)');
throttle.dispose();
