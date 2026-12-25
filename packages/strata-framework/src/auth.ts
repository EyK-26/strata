export { defineAuth } from '@getstrata/bootstrap/auth/accounts';
export type { RecordPolicyContext } from '@getstrata/bootstrap/contracts';
export { activeWorkspaceMember } from '@getstrata/bootstrap/membershipService';
export { isGlobalAdmin } from '@getstrata/core/auth/accessControl';
export { currentAuthUser } from '@getstrata/core/auth/authContext';
export type { AuthUser } from '@getstrata/core/auth/authContext';
export { isWorkspaceAdmin } from '@getstrata/core/auth/membershipContext';
export { Policy, recordPolicy, routePolicy } from '@getstrata/core/auth/policy';
export { resourceAbilities } from '@getstrata/core/http/resources';
