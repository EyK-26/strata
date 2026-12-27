import { describe, expect, test } from 'bun:test';

import { isGlobalAdmin, ROLE_RANK, roleAllows } from '#core/auth/accessControl';

describe('accessControl', () => {
	test('organization role ranks cannot be escalated at runtime', () => {
		expect(Object.isFrozen(ROLE_RANK)).toBe(true);
		expect(Reflect.set(ROLE_RANK, 'member', ROLE_RANK.owner)).toBe(false);
		expect(roleAllows('member', 'owner')).toBe(false);
	});

	test('isGlobalAdmin detects admin role', () => {
		expect(isGlobalAdmin(null)).toBe(false);
		expect(isGlobalAdmin({ isActive: true, authVersion: 0, id: 1, role: 'member' })).toBe(false);
		expect(isGlobalAdmin({ isActive: true, authVersion: 0, id: 1, role: 'admin' })).toBe(true);
	});

	test('roleAllows compares organization role ranks', () => {
		expect(roleAllows(null, 'member')).toBe(false);
		expect(roleAllows(undefined, 'member')).toBe(false);
		expect(roleAllows('member', 'admin')).toBe(false);
		expect(roleAllows('admin', 'member')).toBe(true);
		expect(roleAllows('owner', 'admin')).toBe(true);
		expect(ROLE_RANK.owner).toBeGreaterThan(ROLE_RANK.admin);
	});
});
