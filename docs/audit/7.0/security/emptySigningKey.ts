// Proves: application.ts passes signatureSecret '' when SIGNED_URL_SECRET, SESSION_SECRET and
// OAUTH_STATE_SECRET are all unset; '' is not nullish, so runtimeConfig keeps it and signed URLs
// are HMAC'd with an empty key that anyone can reproduce.
import { createAuthRuntimeConfig } from '/home/user/strata/src/bootstrap/auth/runtimeConfig';
import { temporarySignedUrl, hasValidSignature } from '/home/user/strata/src/core/http/signedUrl';
import { assertProductionSecrets } from '/home/user/strata/src/bootstrap/secretsGuard';

const env = { APP_ENV: 'production', AUTH_DEV_HEADERS: 'false', APP_URL: 'https://api.example.com', TENANCY_DRIVER: 'none', FRONTEND_MODE: 'api',
  JWT_SECRET: 'j'.repeat(48), FEATURE_API_TOKENS: 'true', TOKEN_HASH_PEPPER: 'p'.repeat(40), API_TOKEN_DEFAULT_EXPIRY_DAYS: '30' };
assertProductionSecrets(env); console.log('boot guard passes without SIGNED_URL_SECRET');
// Same expression as src/bootstrap/application.ts:383-384
const secret = (env as any).SESSION_SECRET?.trim() ?? '';
const signatureSecret = (env as any).SIGNED_URL_SECRET?.trim() || secret || (env as any).OAUTH_STATE_SECRET?.trim() || '';
const config = createAuthRuntimeConfig({ environment: env, production: true, jwtSecret: env.JWT_SECRET, signatureSecret }, { users: true, cookie: false, token: true, jwt: true, signedUrls: true });
console.log('config.signatureSecret =', JSON.stringify(config.signatureSecret));
const forged = temporarySignedUrl('/api/v1/admin/export', 3600, { tenant: '9' }, ''); // attacker computes with the empty key
console.log('attacker-forged URL accepted by the app key?', hasValidSignature(`https://api.example.com${forged}`, config.signatureSecret));
