import { describe, expect, test } from 'bun:test';

import { Policy, PolicyDeniedError, PolicyGate } from '#core/auth/policy';
import { withheldRole } from '#core/auth/withheldRole';

class LearnPolicy extends Policy {
	viewPremiumEpisode(user: { id: number } | null, record: { learn_subscriber: boolean } | null) {
		if (!user) {
			return false;
		}

		return record?.learn_subscriber === true;
	}
}

describe('PolicyGate', () => {
	test('supports custom policy action names beyond the base Policy methods', async () => {
		const gate = new PolicyGate<{ learn: LearnPolicy }>();

		gate.register('learn', new LearnPolicy());

		const user = { id: 1 };

		expect(
			await gate.allows('learn', 'viewPremiumEpisode', user, { learn_subscriber: false }),
		).toBe(false);
		expect(await gate.allows('learn', 'viewPremiumEpisode', user, { learn_subscriber: true })).toBe(
			true,
		);
		expect(await gate.allows('learn', 'viewPremiumEpisode', null, null)).toBe(false);
	});

	test('authorize throws when the policy denies access', async () => {
		const gate = new PolicyGate<{ learn: LearnPolicy }>();

		gate.register('learn', new LearnPolicy());

		await expect(
			gate.authorize('learn', 'viewPremiumEpisode', null, { learn_subscriber: false }),
		).rejects.toThrow(PolicyDeniedError);
	});

	test('authorize says what an account with a withheld role is missing', async () => {
		const gate = new PolicyGate<{ learn: LearnPolicy }>();

		gate.register('learn', new LearnPolicy());

		const account = { id: 1, isActive: true, authVersion: 0 };

		const user = { ...account, ...withheldRole([], account) };

		await expect(
			gate.authorize('learn', 'viewPremiumEpisode', user, { learn_subscriber: false }),
		).rejects.toMatchObject({ withheld: expect.stringContaining('multi-factor') });
	});

	test('ignores inherited action names on the Policy prototype', async () => {
		const gate = new PolicyGate<{ learn: LearnPolicy }>();

		gate.register('learn', new LearnPolicy());

		expect(await gate.allows('learn', 'constructor' as 'viewAny', { id: 1 })).toBe(false);
		expect(await gate.allows('learn', 'toString' as 'viewAny', { id: 1 })).toBe(false);
	});
});
