// Proves: membershipScope helpers are default-allow when no principal is established,
// while MembershipService denies the same anonymous caller.
import { appendOrganizationScope, assertOrganizationReadable, scopedOrganizationIds } from '/home/user/strata/src/core/auth/membershipScope';
import { runWithMembershipSnapshot } from '/home/user/strata/src/core/auth/membershipContext';
import MembershipService from '/home/user/strata/src/core/auth/membershipServiceImplementation';

console.log('anonymous appendOrganizationScope({status:"open"}) =', appendOrganizationScope({ status: 'open' }));
console.log('anonymous scopedOrganizationIds() =', scopedOrganizationIds());
assertOrganizationReadable(999); console.log('anonymous assertOrganizationReadable(999): no throw');
// Even inside a membership snapshot with zero orgs, an anonymous caller is unscoped.
runWithMembershipSnapshot(Object.freeze([]), () => console.log('anonymous with empty snapshot =', appendOrganizationScope({})));
const svc = new MembershipService({ listForUser: async () => [], findMembership: async () => null } as any);
console.log('MembershipService.filterAccessibleOrganizationIds([1,2], null) =', await svc.filterAccessibleOrganizationIds([1, 2], null));
await svc.requireOrgAccess(1, 'member', null).catch((e) => console.log('MembershipService.requireOrgAccess(anon) ->', e.constructor.name, e.message));
