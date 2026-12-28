import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { hashPassword, verifyAccountPassword } from '#core/auth/password';

const verify = spyOn(Bun.password, 'verify');

afterEach(() => {
	verify.mockClear();
});

function passwordParameters(hash: unknown) {
	return String(hash).split('$').slice(1, 4);
}

describe('password checks do equal work whether or not an account exists', () => {
	test('a missing hash is still verified at the production Argon2id cost', async () => {
		const realCost = passwordParameters(await hashPassword('correct horse'));

		expect(await verifyAccountPassword('guess', null)).toBe(false);
		expect(await verifyAccountPassword('guess', undefined)).toBe(false);
		expect(verify).toHaveBeenCalledTimes(2);
		expect(realCost).toEqual(['argon2id', 'v=19', 'm=19456,t=2,p=1']);
		expect(passwordParameters(verify.mock.calls[0]?.[1])).toEqual(realCost);
	});

	test('long shared prefixes do not make different passwords equivalent', async () => {
		const prefix = 'é'.repeat(48);

		const hash = await hashPassword(`${prefix}a`);

		expect(await verifyAccountPassword(`${prefix}b`, hash)).toBe(false);
		expect(await verifyAccountPassword(`${prefix}a`, hash)).toBe(true);
	});

	test('a stored hash is verified normally', async () => {
		const hash = await hashPassword('correct horse');

		expect(await verifyAccountPassword('correct horse', hash)).toBe(true);
		expect(await verifyAccountPassword('wrong', hash)).toBe(false);
	});
});
