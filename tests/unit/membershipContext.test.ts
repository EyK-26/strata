import { describe, expect, test } from 'bun:test';

import {
	currentOrgRole,
	hasMinimumOrgRole,
	isWorkspaceAdmin,
	runWithMembershipSnapshot,
} from '#core/auth/membershipContext';
import { runWithTenant } from '#core/tenant/tenantContext';

import { bounded, deferred } from '../fixtures/applicationOwnershipSupport';

describe('membershipContext', () => {
	test('a workspace administrator is an owner or admin of the current workspace with MFA', async () => {
		const memberships = [
			{ organization_id: 5, role: 'admin' as const },
			{ organization_id: 6, role: 'member' as const },
		];

		const administrator = {
			id: 2,
			role: 'member',
			isActive: true,
			authVersion: 0,
			mfaEnabled: true,
			emailVerifiedAt: new Date(),
		} as const;

		await runWithMembershipSnapshot(memberships, async () => {
			const inWorkspace = (id: number, user: Parameters<typeof isWorkspaceAdmin>[0]) =>
				runWithTenant({ id, slug: 'test' }, () => isWorkspaceAdmin(user));

			expect(await inWorkspace(5, administrator)).toBe(true);
			expect(await inWorkspace(6, administrator)).toBe(false);
			expect(await inWorkspace(5, { ...administrator, mfaEnabled: false })).toBe(false);
			expect(await inWorkspace(5, { ...administrator, emailVerifiedAt: undefined })).toBe(false);
			expect(await inWorkspace(5, null)).toBe(false);
			expect(isWorkspaceAdmin(administrator)).toBe(false);
		});
	});
});

test('membership snapshots restore nested snapshots and isolates overlapping requests', async () => {
	const run = (organizationId: number, role: 'owner' | 'admin' | 'member') => {
		const snapshot = Object.freeze([{ organization_id: organizationId, role }]);

		return (next: () => Promise<Response>) => runWithMembershipSnapshot(snapshot, next);
	};

	const outer = run(11, 'owner');

	const inner = run(22, 'admin');

	const competing = run(33, 'member');

	const innerEntered = deferred();

	const competingEntered = deferred();

	const outerRestored = deferred();

	const failure = new Error('nested membership handler failed');

	const first = outer(async () => {
		expect(currentOrgRole(11)).toBe('owner');
		const nested = await inner(async () => {
			expect(currentOrgRole(22)).toBe('admin');
			expect(currentOrgRole(11)).toBeNull();
			innerEntered.resolve();
			await bounded(competingEntered.promise);
			expect(currentOrgRole(22)).toBe('admin');
			expect(currentOrgRole(33)).toBeNull();

			return new Response('nested');
		});

		expect(await nested.text()).toBe('nested');
		expect(currentOrgRole(11)).toBe('owner');
		await expect(
			inner(async () => {
				throw failure;
			}),
		).rejects.toBe(failure);
		expect(currentOrgRole(11)).toBe('owner');
		outerRestored.resolve();

		return new Response('outer');
	});

	const second = competing(async () => {
		await bounded(innerEntered.promise);
		expect(currentOrgRole(33)).toBe('member');
		expect(hasMinimumOrgRole(33, 'admin')).toBe(false);
		competingEntered.resolve();
		await bounded(outerRestored.promise);
		expect(currentOrgRole(33)).toBe('member');
		expect(currentOrgRole(22)).toBeNull();

		return new Response('competing');
	});

	const responses = await bounded(Promise.all([first, second]));

	expect(await Promise.all(responses.map((response) => response.text()))).toEqual([
		'outer',
		'competing',
	]);
	expect(currentOrgRole(11)).toBeNull();
});
