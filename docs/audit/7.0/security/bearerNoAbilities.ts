// Proves: a JWT minted exactly like the generated /api/auth/token (abilities: []) for an ADMIN
// never passes an ability check, while the same admin's session gets the role grants.
import { JwtGuard } from '/home/user/strata/src/core/auth/jwtGuard';
import { SessionGuard } from '/home/user/strata/src/core/auth/sessionGuard';
import { signJwt } from '/home/user/strata/src/core/auth/jwt';
import { tokenCan } from '/home/user/strata/src/core/auth/tokenAbilityChecker';
import { ADMIN_ABILITIES, MEMBER_ABILITIES } from '/home/user/strata/src/core/auth/abilityCatalog';
const roleAbilities = (role: string) => [...(role === 'admin' ? ADMIN_ABILITIES : MEMBER_ABILITIES)]; // src/bootstrap/application.ts:387
const secret = 'z'.repeat(48);
const directory = { findByIdOrThrow: async (id: number) => ({ id, role: 'admin', email_verified_at: null, auth_version: 0, is_active: true }) };
const jwt = new JwtGuard({ secret, directory: directory as any, abilities: roleAbilities });
const token = signJwt({ sub: 1, authVersion: 0, role: 'admin', abilities: [] }, { secret }); // renderApiRoutes.ts:183-189
const ju = (await jwt.authenticate(new Request('http://x', { headers: { authorization: `Bearer ${token}` } }))).user;
const session = new SessionGuard(directory as any, { read: () => ({ userId: 1, issuedAt: Date.now(), authVersion: 0 }), hasCredential: () => true, abilities: roleAbilities, validity: null });
const su = (await session.authenticate(new Request('http://x'))).user;
console.log('admin via JWT     abilities', ju?.abilities, '| webhooks:read ->', tokenCan(ju, 'webhooks:read'));
console.log('admin via session abilities', su?.abilities?.length, 'grants | webhooks:read ->', tokenCan(su, 'webhooks:read'));
