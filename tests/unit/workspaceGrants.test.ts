import { expect, test } from 'bun:test';

import {
	createWorkspacePolicy,
	parseWorkspaceChange,
	runWorkspaceAction,
} from '@getstrata/bootstrap/membershipService';

test('membership commands validate the action and integral account identity', () => {
	for (const payload of [null, 'invite', { userId: 7 }, { action: 'invite' }]) {
		expect(() => parseWorkspaceChange(payload)).toThrow(
			'A membership action and user id are required.',
		);
	}

	for (const userId of ['7', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
		expect(() => parseWorkspaceChange({ action: 'invite', userId })).toThrow(
			'The user id must be a positive integer.',
		);
	}

	for (const payload of [
		{ action: 'grant', userId: 7 },
		{ action: 'role', userId: 7 },
		{ action: 'role', userId: 7, role: 'owner' },
	]) {
		expect(() => parseWorkspaceChange(payload)).toThrow('The membership action is invalid.');
	}

	for (const action of ['invite', 'remove', 'suspend', 'resume'] as const) {
		expect(parseWorkspaceChange({ action, userId: 7, role: 'owner' })).toEqual({
			action,
			userId: 7,
		});
	}

	for (const role of ['admin', 'member'] as const) {
		expect(parseWorkspaceChange({ action: 'role', role, userId: 7, tenantId: 2 })).toEqual({
			action: 'role',
			role,
			userId: 7,
		});
	}
});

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
