import { expect, test } from 'bun:test';

import {
	createWorkspacePolicy,
	parseWorkspaceChange,
	runWorkspaceAction,
} from '@getstrata/bootstrap/membershipService';

test('membership commands validate the action and integral account identity', () => {
	for (const payload of [null, 'invite', { userId: 7 }, { action: 'remove' }]) {
		expect(() => parseWorkspaceChange(payload)).toThrow(
			'A membership action and user id are required.',
		);
	}

	for (const userId of ['7', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
		expect(() => parseWorkspaceChange({ action: 'remove', userId })).toThrow(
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

	for (const payload of [
		{ action: 'invite' },
		{ action: 'invite', userId: 7 },
		{ action: 'invite', email: 7 },
		{ action: 'revoke', email: 'not-an-email' },
	]) {
		expect(() => parseWorkspaceChange(payload)).toThrow('The given data was invalid.');
	}

	expect(() =>
		parseWorkspaceChange({ action: 'invite', email: 'new@example.test', role: 'owner' }),
	).toThrow('The membership action is invalid.');
	for (const role of [undefined, 'admin'] as const) {
		expect(
			parseWorkspaceChange({
				action: 'invite',
				email: ' New@Example.test ',
				userId: 7,
				...(role ? { role } : {}),
			}),
		).toEqual({ action: 'invite', email: 'New@Example.test', role: role ?? 'member' });
	}

	expect(parseWorkspaceChange({ action: 'revoke', email: 'new@example.test' })).toEqual({
		action: 'revoke',
		email: 'new@example.test',
	});

	for (const action of ['remove', 'suspend', 'resume'] as const) {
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
	// Owners and administrators always manage their workspace.
	expect(policy.abilities('admin')).toEqual(['read', 'workspace:manage', 'manage']);
	expect(policy.abilities('owner')).toEqual(['read', 'workspace:manage', 'transfer', 'manage']);
	expect(policy.credentialCeiling()).toEqual(['read', 'workspace:manage', 'manage', 'transfer']);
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
