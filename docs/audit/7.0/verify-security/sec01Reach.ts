// SEC-01 reach in a generated app with APP_ENV unset and secrets unset.
import { JwtGuard } from '/home/user/strata/src/core/auth/jwtGuard';
import { createCookieSessionAuthManager } from '/home/user/strata/src/bootstrap/web/session';
import { csrfTokenOptionsFromEnvironment } from '/home/user/strata/src/core/http/csrfToken';
import { isProductionEnv } from '/home/user/strata/src/core/runtime/appEnv';
const env: Record<string, string | undefined> = { APP_KEY_PREFIX: 'acme', DATABASE_URL: 'postgresql://app@db/app' };
const t = (label: string, fn: () => unknown) => { try { console.log(label, '->', fn()); } catch (e) { console.log(label, '-> THROWS', (e as Error).message); } };
t('isProductionEnv', () => isProductionEnv(env));
// application.ts:370, 382: jwtSecret = JWT_SECRET || SESSION_SECRET || ''
const jwtSecret = env.JWT_SECRET?.trim() || (env.SESSION_SECRET?.trim() ?? '');
t('generated JWT guard with that secret', () => new JwtGuard({ secret: jwtSecret, directory: { findByIdOrThrow: async () => ({}) } as any }) && 'constructed');
t('generated cookie session with that secret', () => createCookieSessionAuthManager({ secret: '', selected: {} as any, policy: {} as any, production: false, rls: false }) && 'constructed');
const csrf = csrfTokenOptionsFromEnvironment(env);
t('CSRF options (no SESSION_SECRET)', () => JSON.stringify({ secret: csrf.secret, cookieName: csrf.cookieName, production: csrf.production }));
