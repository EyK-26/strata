// Proves: AuthManager routes credentials by hard-coded guard NAMES and instanceof checks, so a
// new bearer guard is ignored unless it reuses a magic name or a built-in class.
import { AuthManager, GuestGuard, authenticatedAuth, absentAuth, type AuthGuard } from '/home/user/strata/src/core/auth/guard';

class PatGuard implements AuthGuard { // e.g. a personal-access-token or OAuth introspection guard
  calls = 0;
  authenticate(request: Request) {
    this.calls++;
    return request.headers.get('authorization') === 'Bearer pat_123' ? authenticatedAuth({ id: 1, role: 'member' }, 'bearer') : absentAuth;
  }
}
const req = () => new Request('http://x/api', { headers: { authorization: 'Bearer pat_123' } });
const guest = new GuestGuard({ production: false, allowDevHeaders: false, abilities: { admin: [], member: [] } });

const pat1 = new PatGuard();
const m1 = new AuthManager(guest).registerGuard('pat', pat1);
console.log('registered as "pat":    ', (await m1.authenticate(req())).status, '| guard called', pat1.calls, 'times');

const pat2 = new PatGuard();
const m2 = new AuthManager(pat2);
console.log('as the default guard:   ', (await m2.authenticate(req())).status, '| guard called', pat2.calls, 'times');

const pat3 = new PatGuard();
const m3 = new AuthManager(guest).registerGuard('token', pat3);
console.log('registered as "token":  ', (await m3.authenticate(req())).status, '| guard called', pat3.calls, 'times');
