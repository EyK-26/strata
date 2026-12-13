import { expect, test } from 'bun:test';

import { createWorkspacePolicy } from '@getstrata/bootstrap/membershipService';

test('workspace policies snapshot named grants independently from platform privileges', () => {
	const extra = { member: [], admin: ['manage'], owner: ['transfer', 'manage'] };

	const policy = createWorkspacePolicy(['read'], extra);

	extra.admin.push('transfer');
	policy.credentialCeiling().push('other');
	expect(policy.abilities('member')).toEqual(['read']);
	expect(policy.abilities('admin')).toEqual(['read', 'manage']);
	expect(policy.abilities('owner')).toEqual(['read', 'transfer', 'manage']);
	expect(policy.credentialCeiling()).toEqual(['read', 'manage', 'transfer']);
	expect(() => createWorkspacePolicy(['*'], extra)).toThrow('individual abilities');
	expect(() => createWorkspacePolicy([], { ...extra, owner: [''] })).toThrow(
		'individual abilities',
	);
});
