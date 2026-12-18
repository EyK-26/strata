import { describe, expect, test } from 'bun:test';

import {
	isGlobalAdmin,
	requireAuthenticatedUser,
	resolveUserId,
	ROLE_RANK,
	roleAllows,
} from '@getstrata/core/auth/accessControl';
import { runWithAuthUser } from '@getstrata/core/auth/authContext';
import { ForbiddenError } from '@getstrata/core/errors/http';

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

	test('requireAuthenticatedUser throws when no user is in context', () => {
		expect(() => requireAuthenticatedUser()).toThrow(ForbiddenError);
		expect(() => requireAuthenticatedUser()).toThrow('Authentication required.');

		runWithAuthUser({ isActive: true, authVersion: 0, id: 1, role: 'member' }, () => {
			expect(requireAuthenticatedUser()).toEqual({
				isActive: true,
				authVersion: 0,
				id: 1,
				role: 'member',
			});
		});
	});

	test('resolveUserId validates numeric user ids', () => {
		expect(resolveUserId({ isActive: true, authVersion: 0, id: 42, role: 'member' })).toBe(42);
		expect(resolveUserId({ isActive: true, authVersion: 0, id: '7', role: 'member' })).toBe(7);

		expect(() => resolveUserId({ isActive: true, authVersion: 0, id: 0, role: 'member' })).toThrow(
			'Invalid authenticated user.',
		);
		expect(() =>
			resolveUserId({ isActive: true, authVersion: 0, id: 'bad', role: 'member' }),
		).toThrow('Invalid authenticated user.');
	});
});

test('numeric principal ids must be canonical positive safe integers', () => {
	for (const id of [1, Number.MAX_SAFE_INTEGER, '1', String(Number.MAX_SAFE_INTEGER)]) {
		expect(resolveUserId({ isActive: true, authVersion: 0, id })).toBe(Number(id));
	}

	for (const id of [
		'',
		'0',
		'00',
		'01',
		'-1',
		'+1',
		'1.0',
		'1e2',
		'0x10',
		' 1',
		'1 ',
		'1\n',
		'1suffix',
		'external-actor',
		'9007199254740992',
		0,
		-1,
		1.5,
		NaN,
		Infinity,
		Number.MAX_SAFE_INTEGER + 1,
	]) {
		try {
			resolveUserId({ isActive: true, authVersion: 0, id });
			throw new Error('Malformed principal id was accepted');
		} catch (error) {
			expect(error).toBeInstanceOf(ForbiddenError);
			expect(error).toMatchObject({ status: 403 });
		}
	}

	for (const user of [null, undefined]) {
		expect(() => resolveUserId(user)).toThrow(ForbiddenError);
	}
});
