import { assertProductionSecrets } from '/home/user/strata/src/bootstrap/secretsGuard';
const prod = { APP_ENV: 'production', AUTH_DEV_HEADERS: 'false', APP_URL: 'https://app.example.com', TENANCY_DRIVER: 'none' };
for (const [label, extra] of [
  ['FRONTEND_MODE=api (SPA cookie sessions), SESSION_SECRET=abc', { FRONTEND_MODE: 'api', SESSION_SECRET: 'abc' }],
  ['FRONTEND_MODE=server-htmx, SESSION_SECRET=abc', { FRONTEND_MODE: 'server-htmx', SESSION_SECRET: 'abc' }],
  ['token auth, TOKEN_HASH_PEPPER=x, SIGNED_URL_SECRET=x, OAUTH_STATE_SECRET=x, FEATURE_OAUTH', { FRONTEND_MODE: 'api', FEATURE_API_TOKENS: 'true', TOKEN_HASH_PEPPER: 'x', API_TOKEN_DEFAULT_EXPIRY_DAYS: '30', SIGNED_URL_SECRET: 'x', FEATURE_OAUTH: 'true', OAUTH_STATE_SECRET: 'x' }],
] as const) {
  try { assertProductionSecrets({ ...prod, ...extra }); console.log(label, '-> passes'); } catch (e) { console.log(label, '->', (e as Error).message); }
}
