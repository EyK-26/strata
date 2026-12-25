import { describe, expect, test } from 'bun:test';

import { currentAuthUser, runWithAuthUser } from '@getstrata/core/auth/authContext';
import {
	currentOrganizationIds,
	currentOrgRole,
	hasMinimumOrgRole,
	hasOrgMembership,
	isWorkspaceAdmin,
	runWithMembershipContext,
} from '@getstrata/core/auth/membershipContext';
import { createMembershipContextMiddleware } from '@getstrata/core/auth/membershipContextMiddleware';
import type { MembershipLookup } from '@getstrata/core/contracts/membership';
import { runWithTenant } from '@getstrata/core/tenant/tenantContext';

import { bounded, deferred } from '../fixtures/applicationOwnershipSupport';

describe('membershipContext', () => {
	test('a workspace administrator is an owner or admin of the current workspace with MFA', async () => {
		const lookup = {
			listForUser: async () => [
				{ id: 1, organization_id: 5, user_id: 2, role: 'admin', created_at: new Date() },
				{ id: 2, organization_id: 6, user_id: 2, role: 'member', created_at: new Date() },
			],
		} as unknown as MembershipLookup;

		const administrator = {
			id: 2,
			role: 'member',
			isActive: true,
			authVersion: 0,
			mfaEnabled: true,
			emailVerifiedAt: new Date(),
		} as const;

		await runWithMembershipContext(lookup, administrator, async () => {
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

	test('loads explicit memberships regardless of platform role and skips anonymous lookup', async () => {
		const lookup = {
			listForUser: async (id: number) => {
				expect(id).toBe(2);

				return [
					{ id: 1, organization_id: 5, user_id: 2, role: 'admin' as const, created_at: new Date() },
					{
						id: 2,
						organization_id: 6,
						user_id: 2,
						role: 'member' as const,
						created_at: new Date(),
					},
				];
			},
			findMembership: async () => null,
			listForOrganization: async () => [],
			addMember: async () => {
				throw new Error('unused');
			},
			removeMember: async () => undefined,
			updateMemberRole: async () => {
				throw new Error('unused');
			},
		};

		await runWithAuthUser({ isActive: true, authVersion: 0, id: 2, role: 'member' }, async () => {
			await runWithMembershipContext(lookup, currentAuthUser(), () => {
				expect(currentOrganizationIds()).toEqual([5, 6]);
				expect(currentOrgRole(5)).toBe('admin');
				expect(hasOrgMembership(6)).toBe(true);
				expect(hasOrgMembership(9)).toBe(false);
				expect(hasMinimumOrgRole(5, 'admin')).toBe(true);
				expect(hasMinimumOrgRole(6, 'admin')).toBe(false);
				expect(hasMinimumOrgRole(9, 'member')).toBe(false);
			});
		});

		await runWithMembershipContext(
			lookup,
			{ isActive: true, authVersion: 0, id: 2, role: 'admin' },
			() => {
				expect(currentOrganizationIds()).toEqual([5, 6]);
				expect(currentOrgRole(6)).toBe('member');
				expect(hasMinimumOrgRole(6, 'admin')).toBe(false);
				expect(hasOrgMembership(9)).toBe(false);
			},
		);
		await runWithMembershipContext(lookup, null, () => {
			expect(currentOrganizationIds()).toEqual([]);
		});
	});
});

test('exported membership middleware restores nested snapshots and isolates overlapping requests', async () => {
	const request = new Request('http://example.test/memberships');

	const outer = createMembershipContextMiddleware(
		Object.freeze([{ organization_id: 11, role: 'owner' as const }]),
	);

	const inner = createMembershipContextMiddleware(
		Object.freeze([{ organization_id: 22, role: 'admin' as const }]),
	);

	const competing = createMembershipContextMiddleware(
		Object.freeze([{ organization_id: 33, role: 'member' as const }]),
	);

	const innerEntered = deferred();

	const competingEntered = deferred();

	const outerRestored = deferred();

	const failure = new Error('nested membership handler failed');

	const first = outer(request, async () => {
		expect(currentOrganizationIds()).toEqual([11]);
		expect(currentOrgRole(11)).toBe('owner');
		const nested = await inner(request, async () => {
			expect(currentOrganizationIds()).toEqual([22]);
			expect(currentOrgRole(11)).toBeNull();
			innerEntered.resolve();
			await bounded(competingEntered.promise);
			expect(currentOrganizationIds()).toEqual([22]);
			expect(currentOrgRole(33)).toBeNull();

			return new Response('nested');
		});

		expect(await nested.text()).toBe('nested');
		expect(currentOrganizationIds()).toEqual([11]);
		await expect(
			inner(request, async () => {
				throw failure;
			}),
		).rejects.toBe(failure);
		expect(currentOrganizationIds()).toEqual([11]);
		outerRestored.resolve();

		return new Response('outer');
	});

	const second = competing(request, async () => {
		await bounded(innerEntered.promise);
		expect(currentOrganizationIds()).toEqual([33]);
		expect(hasMinimumOrgRole(33, 'admin')).toBe(false);
		competingEntered.resolve();
		await bounded(outerRestored.promise);
		expect(currentOrganizationIds()).toEqual([33]);
		expect(currentOrgRole(22)).toBeNull();

		return new Response('competing');
	});

	const responses = await bounded(Promise.all([first, second]));

	expect(await Promise.all(responses.map((response) => response.text()))).toEqual([
		'outer',
		'competing',
	]);
	expect(currentOrganizationIds()).toEqual([]);
	expect(currentOrgRole(11)).toBeNull();
});
