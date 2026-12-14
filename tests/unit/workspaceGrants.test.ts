import { expect, test } from 'bun:test';

import { createWorkspacePolicy, runWorkspaceAction } from '@getstrata/bootstrap/membershipService';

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

test('workspace actions reject a signed identity without an owned transaction capability', async () => {
	const policy = createWorkspacePolicy([], { member: [], admin: ['manage'], owner: ['manage'] });

	await expect(
		runWorkspaceAction(
			{
				actor: { kind: 'principal', claims: { id: 7, authVersion: 1, abilities: ['manage'] } },
				tenant: { id: 1 },
				policy: {
					async run() {
						throw new Error('unexpected database access');
					},
				},
			},
			policy,
			{ role: 'admin', ability: 'manage' },
			async () => {
				throw new Error('unexpected write');
			},
		),
	).rejects.toThrow('Workspace principal required');
});
