// Verifies the SEC-15 comparison: generated cookie apps use CookieSessionGuard with a mapUser that
// sets no abilities (renderAuth.ts:263), so an admin's cookie session is denied too (not "8 grants").
import { CookieSessionGuard } from '/home/user/strata/src/bootstrap/web/session';
import { tokenCan } from '/home/user/strata/src/core/auth/tokenAbilityChecker';
const store: any = { hasCredential: () => true, read: async () => ({ id: 1, name: 'A', email: 'a@x', auth_version: 0, is_active: true, is_admin: true, email_verified_at: null }) };
// mapUser copied from packages/strata-starter/src/renderAuth.ts:263
const mapUser = (user: any) => ({ id: user.id, name: user.name, email: user.email, authVersion: user.auth_version, isActive: user.is_active, role: user.is_admin ? 'admin' : 'member', ...(user.email_verified_at !== undefined ? { emailVerifiedAt: user.email_verified_at } : {}) });
const outcome: any = await new CookieSessionGuard(store, mapUser).authenticate(new Request('http://x'));
console.log('generated cookie session, admin:', outcome.status, 'abilities', outcome.user?.abilities, '| webhooks:read ->', tokenCan(outcome.user, 'webhooks:read'));
