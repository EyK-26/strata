// Proves several secret-default gaps against the framework's own APIs.
import { assertProductionSecrets } from '/home/user/strata/src/bootstrap/secretsGuard';
import { jwtOptionsFromEnvironment, signJwt, verifyJwt } from '/home/user/strata/src/core/auth/jwt';
import { isProductionEnv } from '/home/user/strata/src/core/runtime/appEnv';

const run = (label: string, fn: () => unknown) => { try { console.log(label, '->', fn()); } catch (e) { console.log(label, '-> THROWS', (e as Error).message); } };

// A) No APP_ENV / NODE_ENV (e.g. a systemd unit or PaaS without them): treated as development.
const bare = { DATABASE_URL: 'postgresql://app:x@db/app', TENANCY_DRIVER: 'none' };
run('A isProductionEnv({}) ', () => isProductionEnv(bare));
run('A assertProductionSecrets(bare)', () => (assertProductionSecrets(bare), 'passes'));
const derived = jwtOptionsFromEnvironment(bare).secret;
console.log('A JWT secret with nothing configured =', JSON.stringify(derived));
const forged = signJwt({ sub: 1, role: 'admin' }, { secret: 'strata-dev-jwt-secret' });
console.log('A attacker-forged token verifies:', verifyJwt(forged, derived)?.sub === 1);

// B) Production: JWT_SECRET falls back to SESSION_SECRET (docs: "must be set outside development").
const prodBase = { APP_ENV: 'production', AUTH_DEV_HEADERS: 'false', APP_URL: 'https://app.example.com', TENANCY_DRIVER: 'none', FRONTEND_MODE: 'api' };
run('B prod JWT secret without JWT_SECRET', () => jwtOptionsFromEnvironment({ ...prodBase, SESSION_SECRET: 's'.repeat(40) }).secret === 's'.repeat(40) ? 'reuses SESSION_SECRET' : 'own');
// C) Production accepts a 6-character HS256 key.
run('C assertProductionSecrets(JWT_SECRET=secret)', () => (assertProductionSecrets({ ...prodBase, JWT_SECRET: 'secret' }), 'passes'));
// D) The generated .env.example MFA key (no "change-me") passes the production guard.
run('D assertProductionSecrets(published example KMS key)', () => (assertProductionSecrets({ ...prodBase, FEATURE_MFA: 'true', KMS_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' }), 'passes'));
