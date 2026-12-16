import { describe, expect, test } from 'bun:test';

import {
	buildOtpauthUrl,
	findTotpStep,
	generateTotp,
	generateTotpSecret,
	isValidTotpEnrollmentSecret,
	verifyTotp,
} from '@getstrata/core/security/totp';

import { restoreEnvVar } from '../helpers/restoreEnv';

describe('totp', () => {
	const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

	test('generates six digit codes', () => {
		const code = generateTotp(secret, 59_999_999);

		expect(code).toMatch(/^\d{6}$/u);
		expect(generateTotp(secret)).toMatch(/^\d{6}$/u);
	});

	test('verifies generated codes within the default window', () => {
		const timestep = Math.floor(Date.now() / 30_000);

		const code = generateTotp(secret, timestep);

		expect(verifyTotp(secret, code)).toBe(true);
		expect(verifyTotp(secret, generateTotp(secret, timestep - 1))).toBe(true);
		expect(verifyTotp(secret, generateTotp(secret, timestep + 1))).toBe(true);
	});

	test('rejects invalid codes', () => {
		expect(verifyTotp(secret, '000000')).toBe(false);
		expect(verifyTotp(secret, '12345')).toBe(false);
		expect(verifyTotp(secret, 'abcdef')).toBe(false);
	});

	test('rejects invalid base32 secrets', () => {
		expect(() => generateTotp('!!!!', 1)).toThrow('Invalid base32 character in MFA secret.');
	});

	test('verification rejects malformed or empty submitted secrets without throwing', () => {
		expect(verifyTotp('!!!!', '123456')).toBe(false);
		expect(verifyTotp('', generateTotp(''))).toBe(false);
		expect(verifyTotp('A', generateTotp('A'))).toBe(false);
	});

	test('enrollment accepts only secrets with at least 128 bits', () => {
		const below = 'A'.repeat(25);

		const atLimit = 'A'.repeat(26);

		const above = 'A'.repeat(28);

		expect(isValidTotpEnrollmentSecret(below)).toBe(false);
		expect(isValidTotpEnrollmentSecret(atLimit)).toBe(true);
		expect(isValidTotpEnrollmentSecret(above)).toBe(true);
		expect(isValidTotpEnrollmentSecret('!')).toBe(false);
		expect(verifyTotp(below, generateTotp(below))).toBe(true);
	});

	test('generateTotpSecret produces a verifiable secret', () => {
		const generated = generateTotpSecret();

		expect(generated).toMatch(/^[A-Z2-7]+$/u);
		const timestep = Math.floor(Date.now() / 30_000);

		expect(verifyTotp(generated, generateTotp(generated, timestep))).toBe(true);
	});

	test('buildOtpauthUrl encodes issuer and account', () => {
		const url = buildOtpauthUrl({
			secret: 'JBSWY3DPEHPK3PXP',
			account: 'admin@strata.test',
			issuer: 'Strata',
		});

		expect(url.startsWith('otpauth://totp/')).toBe(true);
		expect(url).toContain('secret=JBSWY3DPEHPK3PXP');
		expect(url).toContain('issuer=Strata');
	});

	test('buildOtpauthUrl uses an explicit issuer independent of APP_NAME', () => {
		const previous = process.env.APP_NAME;

		try {
			delete process.env.APP_NAME;
			expect(
				buildOtpauthUrl({ secret: 'JBSWY3DPEHPK3PXP', account: 'admin@strata.test' }),
			).toContain('issuer=Strata');

			process.env.APP_NAME = 'Acme';
			expect(
				buildOtpauthUrl({
					secret: 'JBSWY3DPEHPK3PXP',
					account: 'admin@strata.test',
					issuer: 'Acme',
				}),
			).toContain('issuer=Acme');
		} finally {
			restoreEnvVar('APP_NAME', previous);
		}
	});
});

test('step proofs identify the accepted counter and preserve boolean verification', () => {
	const originalNow = Date.now;

	const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

	try {
		Date.now = () => 1_700_000_000_000;
		const step = Math.floor(Date.now() / 30_000);

		for (const offset of [-1, 0, 1]) {
			expect(findTotpStep(secret, ` ${generateTotp(secret, step + offset)} `)).toBe(step + offset);
		}

		expect(findTotpStep(secret, generateTotp(secret, step - 2))).toBeNull();
		expect(findTotpStep(secret, generateTotp(secret, step + 1), 0)).toBeNull();
		expect(findTotpStep(secret, 'invalid')).toBeNull();
		expect(findTotpStep('', '123456')).toBeNull();
		expect(findTotpStep('!', '123456')).toBeNull();
		Date.now = () => 0;
		expect(findTotpStep(secret, generateTotp(secret, 0))).toBe(0);
		expect(verifyTotp(secret, generateTotp(secret, 0))).toBe(true);
	} finally {
		Date.now = originalNow;
	}
});
