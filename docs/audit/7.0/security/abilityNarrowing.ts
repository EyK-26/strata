// Proves: JwtGuard narrows claimed abilities to the account's current role; DatabaseTokenGuard
// passes the token row's abilities through, so a demoted user's opaque token keeps admin abilities.
import { DatabaseTokenGuard } from '/home/user/strata/src/core/auth/guard';
import { JwtGuard } from '/home/user/strata/src/core/auth/jwtGuard';
import { signJwt } from '/home/user/strata/src/core/auth/jwt';
import { tokenCan } from '/home/user/strata/src/core/auth/tokenAbilityChecker';
import { resolveAbilitiesForRole } from '/home/user/strata/src/core/auth/abilityCatalog';

const secret = 'y'.repeat(48);
// Account 5 was an admin when both credentials were issued; it is now a member.
const record = { id: 5, role: 'member', email_verified_at: null };
const jwt = new JwtGuard({ secret, directory: { findByIdOrThrow: async () => record } as any, abilities: resolveAbilitiesForRole });
// Same shape the generated resolveUserFromToken returns: live role, abilities from the token row.
const opaque = new DatabaseTokenGuard({ resolveUserFromToken: async () => ({ id: 5, role: 'member', abilities: ['webhooks:write', 'audit:export'] }) });
const req = (t: string) => new Request('http://x', { headers: { authorization: `Bearer ${t}` } });
const j = await jwt.authenticate(req(signJwt({ sub: 5, abilities: ['webhooks:write', 'audit:export'] }, { secret })));
const o = await opaque.authenticate(req('opaque-token-value'));
console.log('JWT    user abilities:', j.user?.abilities, '-> webhooks:write allowed?', tokenCan(j.user, 'webhooks:write'));
console.log('Opaque user abilities:', o.user?.abilities, '-> webhooks:write allowed?', tokenCan(o.user, 'webhooks:write'));
