import { describe, expect, test } from 'bun:test';

import { createTokenAbilityChecker } from '@getstrata/core/auth/tokenAbilityChecker';
import { ForbiddenError } from '@getstrata/core/errors/http';

describe('token ability checker', () => {
	const checker = createTokenAbilityChecker();

	test('allows wildcard and exact abilities', () => {
		expect(checker.tokenCan(null, 'audit:export')).toBe(false);
		expect(checker.tokenCan({ isActive: true, authVersion: 0, id: 1 }, 'audit:export')).toBe(false);
		expect(
			checker.tokenCan(
				{ isActive: true, authVersion: 0, id: 1, abilities: ['audit:export'] },
				'audit:export',
			),
		).toBe(true);
		expect(
			checker.tokenCan({ isActive: true, authVersion: 0, id: 1, abilities: ['*'] }, 'audit:export'),
		).toBe(true);
		expect(
			checker.tokenCan(
				{ isActive: true, authVersion: 0, id: 1, abilities: ['other'] },
				'audit:export',
			),
		).toBe(false);
	});

	test('requireAbility throws when the ability is missing', () => {
		expect(() =>
			checker.requireAbility(
				{ isActive: true, authVersion: 0, id: 1, abilities: ['other'] },
				'audit:export',
			),
		).toThrow(ForbiddenError);
		expect(() =>
			checker.requireAbility(
				{ isActive: true, authVersion: 0, id: 1, abilities: ['*'] },
				'audit:export',
			),
		).not.toThrow();
	});
});

test('malformed capability metadata and blank ability checks fail closed', () => {
	for (const abilities of ['*', { includes: () => true }, ['*', 42], null]) {
		expect(
			createTokenAbilityChecker().tokenCan(
				{ isActive: true, authVersion: 0, id: 1, abilities: abilities as never },
				'read',
			),
		).toBe(false);
	}

	const checker = createTokenAbilityChecker();

	for (const ability of ['', ' ', '\n']) {
		expect(
			checker.tokenCan({ isActive: true, authVersion: 0, id: 1, abilities: ['*'] }, ability),
		).toBe(false);
		expect(() =>
			checker.requireAbility({ isActive: true, authVersion: 0, id: 1, abilities: ['*'] }, ability),
		).toThrow(ForbiddenError);
	}
});
