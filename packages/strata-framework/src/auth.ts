export { defineAuth } from '#bootstrap/auth/accounts';
export type { RecordPolicyContext } from '#bootstrap/contracts';
export { activeWorkspaceMember } from '#bootstrap/membershipService';
export { isGlobalAdmin } from '#core/auth/accessControl';
export { currentAuthUser } from '#core/auth/authContext';
export type { AuthUser } from '#core/auth/authContext';
export { isWorkspaceAdmin } from '#core/auth/membershipContext';
export { Policy, recordPolicy, routePolicy } from '#core/auth/policy';
export { resourceAbilities } from '#core/http/resources';
