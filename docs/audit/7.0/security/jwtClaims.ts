// Proves: verifyJwt/JwtGuard ignore aud, iss, nbf and future iat; no kid means one secret only;
// and JwtGuard cannot authenticate non-numeric (UUID) subjects.
import { createHmac } from 'node:crypto';
import { verifyJwt, signJwt } from '/home/user/strata/src/core/auth/jwt';
import { JwtGuard } from '/home/user/strata/src/core/auth/jwtGuard';
const secret = 'x'.repeat(48);
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const mint = (claims: Record<string, unknown>, header: Record<string, unknown> = { alg: 'HS256', typ: 'JWT' }) => {
  const input = `${b64(header)}.${b64(claims)}`;
  return `${input}.${createHmac('sha256', secret).update(input).digest('base64url')}`;
};
const now = Date.now() / 1000;
const t = mint({ sub: 7, aud: 'billing-service', iss: 'some-other-app', nbf: now + 86400, iat: now + 86400, exp: now + 172800 }, { alg: 'HS256', typ: 'at+jwt', kid: 'retired-key' });
console.log('foreign aud/iss, nbf and iat +1 day, unknown kid -> verifyJwt:', verifyJwt(t, secret) ? 'ACCEPTED' : 'rejected');
const directory = { findByIdOrThrow: async (id: number) => ({ id, role: 'member', email_verified_at: null }) };
const guard = new JwtGuard({ secret, directory: directory as any });
const req = (tok: string) => new Request('http://x', { headers: { authorization: `Bearer ${tok}` } });
console.log('JwtGuard on that token:', (await guard.authenticate(req(t))).status);
console.log('JwtGuard, UUID subject:', (await guard.authenticate(req(signJwt({ sub: '8d0f6c1e-0000-4000-8000-000000000000' }, { secret })))).status);
