// Proves: (1) an issuer with a trailing slash (Auth0 style "https://tenant.auth0.com/") can never
// verify, because the configured issuer is stripped but the token's iss is compared verbatim;
// (2) the code flow always demands at_hash although OIDC Core makes it OPTIONAL there.
import { generateKeyPairSync, createSign } from 'node:crypto';
import { createOidcClient, oidcAccessTokenHash } from '/home/user/strata/src/core/auth/oauth/oidcIdToken';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json({ keys: [jwk] }) });
const jwksUri = `http://127.0.0.1:${server.port}/jwks`;
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const sign = (claims: Record<string, unknown>) => {
  const input = `${b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${b64(claims)}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(privateKey).toString('base64url')}`;
};
const client = createOidcClient({ production: false, allowPrivate: true });
const now = Math.floor(Date.now() / 1000);
const base = { sub: 'u1', aud: 'client-1', nonce: 'n1', exp: now + 300, iat: now, email: 'a@example.com', email_verified: true };
const check = async (label: string, issuer: string, claims: Record<string, unknown>, accessToken?: string) => {
  try { await client.verifyIdToken(sign(claims), { issuer, clientId: 'client-1', nonce: 'n1', jwksUri, ...(accessToken ? { accessToken } : {}) }); console.log(label, '-> accepted'); }
  catch (e) { console.log(label, '->', (e as Error).message); }
};
await check('issuer without slash, iss without slash   ', 'https://idp.example', { ...base, iss: 'https://idp.example', at_hash: oidcAccessTokenHash('at') }, 'at');
await check('issuer "https://t.auth0.com/" (as published)', 'https://t.auth0.com/', { ...base, iss: 'https://t.auth0.com/', at_hash: oidcAccessTokenHash('at') }, 'at');
await check('valid code-flow token without at_hash      ', 'https://idp.example', { ...base, iss: 'https://idp.example' }, 'at');
server.stop(true);
