// Proves: a cookie-only production app (no API tokens) passes the boot guard without
// TOKEN_HASH_PEPPER, then password-reset/verification tokens and MFA recovery codes throw at use.
import { assertProductionSecrets } from '/home/user/strata/src/bootstrap/secretsGuard';
import { generateOneTimeToken } from '/home/user/strata/src/core/auth/oneTimeToken';
import { generateRecoveryCodes, hashRecoveryCode, recoveryCodeMatches } from '/home/user/strata/src/core/security/recoveryCodes';

const env = { APP_ENV: 'production', AUTH_DEV_HEADERS: 'false', APP_URL: 'https://app.example.com', TENANCY_DRIVER: 'none',
  FRONTEND_MODE: 'server-htmx', SESSION_SECRET: 'x'.repeat(48), FEATURE_MFA: 'true', KMS_ENCRYPTION_KEY: 'ab'.repeat(32) };
assertProductionSecrets(env); console.log('boot guard: passes (no TOKEN_HASH_PEPPER required)');
for (const k of Object.keys(process.env)) if (k === 'TOKEN_HASH_PEPPER') delete process.env[k];
Object.assign(process.env, env);
const tryIt = (label: string, fn: () => unknown) => { try { fn(); console.log(label, 'ok'); } catch (e) { console.log(label, '-> THROWS:', (e as Error).message); } };
tryIt('forgot-password generateOneTimeToken()', () => generateOneTimeToken());
tryIt('MFA enrollment hashRecoveryCode()', () => generateRecoveryCodes().map(hashRecoveryCode));
tryIt('MFA login with a wrong TOTP (falls through to recovery codes)', () => recoveryCodeMatches('000000', 'x'));
