import { describe, expect, test } from 'bun:test';

import { hasVerifiedEmail } from '@getstrata/core/auth/emailVerification';

describe('emailVerification', () => {
	test('hasVerifiedEmail treats missing, undefined, and null timestamps as unverified', () => {
		expect(hasVerifiedEmail({ isActive: true, authVersion: 0, id: 1 })).toBe(false);
		expect(
			hasVerifiedEmail({ isActive: true, authVersion: 0, id: 1, emailVerifiedAt: undefined }),
		).toBe(false);
		expect(
			hasVerifiedEmail({ isActive: true, authVersion: 0, id: 1, emailVerifiedAt: new Date() }),
		).toBe(true);
		expect(
			hasVerifiedEmail({
				isActive: true,
				authVersion: 0,
				id: 1,
				emailVerifiedAt: '2026-01-01T00:00:00.000Z',
			}),
		).toBe(true);
		expect(hasVerifiedEmail({ isActive: true, authVersion: 0, id: 1, emailVerifiedAt: null })).toBe(
			false,
		);
	});
});
