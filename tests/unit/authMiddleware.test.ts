import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { MEMBER_ABILITIES } from '#core/auth/abilityCatalog';
import { AuthManager, GuestGuard } from '#core/auth/guard';

import {
	enableDevAuthHeaders,
	guestGuardOptions,
	restoreDevAuthHeaders,
} from '../helpers/devAuthHeaders';

describe('GuestGuard', () => {
	let previousHeaders: string | undefined;

	beforeEach(() => {
		previousHeaders = enableDevAuthHeaders();
	});
	afterEach(() => {
		restoreDevAuthHeaders(previousHeaders);
	});
	test('resolves users from development auth headers', async () => {
		const auth = new AuthManager(new GuestGuard(guestGuardOptions()));

		const user = await auth.resolve(
			new Request('http://example.test/organizations', {
				headers: {
					'x-authenticated-user-id': '7',
					'x-authenticated-user-role': 'member',
				},
			}),
		);

		expect(user).toEqual({
			isActive: true,
			authVersion: 0,
			id: '7',
			role: 'member',
			abilities: [...MEMBER_ABILITIES],
			emailVerifiedAt: null,
		});
	});
});
