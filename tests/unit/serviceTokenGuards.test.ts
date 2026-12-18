import { describe, expect, test } from 'bun:test';

import type { AuthAccountLookup } from '@getstrata/core/contracts/authUserDirectory';
import { ServiceContainer } from '@getstrata/core/contracts/container';
import {
	CORE_AUTH_USER_DIRECTORY_TOKEN,
	isAbilityChecker,
	isAuthUserDirectory,
	resolveAuthUserDirectory,
} from '@getstrata/core/contracts/serviceTokens';

describe('isAbilityChecker', () => {
	test('accepts objects exposing both ability methods', () => {
		expect(isAbilityChecker({ tokenCan: () => true, requireAbility: () => undefined })).toBe(true);
	});

	test('rejects non-objects and objects missing an ability method', () => {
		expect(isAbilityChecker(null)).toBe(false);
		expect(isAbilityChecker('checker')).toBe(false);
		expect(isAbilityChecker({ tokenCan: () => true })).toBe(false);
		expect(isAbilityChecker({ tokenCan: true, requireAbility: () => undefined })).toBe(false);
	});
});

describe('resolveAuthUserDirectory', () => {
	test('is null when no directory is registered', () => {
		expect(resolveAuthUserDirectory(new ServiceContainer())).toBeNull();
	});

	test('returns a registered directory capability', () => {
		const container = new ServiceContainer();

		const directory = {
			findByIdOrThrow: async () => ({ id: 1, role: 'member', is_active: true, auth_version: 0 }),
		};

		container.set(CORE_AUTH_USER_DIRECTORY_TOKEN, directory);

		expect(isAuthUserDirectory(directory)).toBe(true);
		expect(resolveAuthUserDirectory(container)).toBe(directory);
	});

	test('recognises only objects with a lookup method as directories', () => {
		expect(isAuthUserDirectory(undefined)).toBe(false);
		expect(isAuthUserDirectory({ findByIdOrThrow: 'user' })).toBe(false);
	});

	test('rejects a registered value that is not a directory', () => {
		const container = new ServiceContainer();

		// Simulate a misconfigured binding that bypasses the token's static type.
		container.set(CORE_AUTH_USER_DIRECTORY_TOKEN, {
			findById: () => null,
		} as unknown as AuthAccountLookup);

		expect(() => resolveAuthUserDirectory(container)).toThrow(
			new TypeError('Invalid auth account lookup capability.'),
		);
	});
});
