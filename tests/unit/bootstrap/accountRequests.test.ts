import { expect, test } from 'bun:test';

import {
	accountRequestContracts,
	grantTokenAbilities,
	parseCredentialManagement,
	parseForgotPasswordEmail,
	parseLoginCredentials,
	parseRegisterCredentials,
	parseTokenCredentials,
} from '#bootstrap/auth/accountRequests';

test('the published token contract documents login fields and constrained token options', () => {
	expect(accountRequestContracts.token.schema).toMatchObject({
		allOf: [
			{ required: ['email', 'password'] },
			{
				properties: {
					abilities: {
						type: 'array',
						maxItems: 64,
						items: { type: 'string', pattern: '^[\\w][\\w.:-]{0,99}$' },
					},
					expires_in_days: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
				},
			},
		],
	});
});

test('credential parsing normalizes email and enforces registration password policy', () => {
	expect(parseLoginCredentials({ email: 'Member@EXAMPLE.com', password: 'secret' }).email).toBe(
		'member@example.com',
	);
	expect(() =>
		parseRegisterCredentials({ name: 'Member', email: 'member@example.com', password: 'short' }),
	).toThrow();
});

test('new passwords count exact Unicode code points and enforce the UTF-8 byte limit', () => {
	const profile = { name: ' Member ', email: 'Member@EXAMPLE.com' };

	for (const password of [' e\u0301📦📦📦📦 ', '📦'.repeat(8), '📦'.repeat(64), 'a'.repeat(256)]) {
		expect(parseRegisterCredentials({ ...profile, password })).toEqual({
			name: 'Member',
			email: 'member@example.com',
			password,
		});
	}

	for (const password of [
		'📦'.repeat(4),
		`${'📦'.repeat(64)}a`,
		'a'.repeat(257),
		' \t '.repeat(3),
		'abcdefgh\0',
		'abcdefgh\ud800',
		12345678,
	]) {
		expect(() => parseRegisterCredentials({ ...profile, password })).toThrow();
	}

	// The refusal names the limit that was exceeded.
	for (const [password, message] of [
		['short', 'Use at least 8 characters.'],
		['📦'.repeat(65), 'Use a shorter password.'],
	]) {
		expect(() => parseRegisterCredentials({ ...profile, password })).toThrow(
			expect.objectContaining({ details: { password: [message] } }),
		);
	}

	const properties = {
		password: {
			minLength: 8,
			maxLength: 256,
			description: expect.stringContaining('256 UTF-8 bytes'),
		},
	};

	expect(accountRequestContracts.register.schema).toMatchObject({
		required: ['name', 'email', 'password'],
		properties,
	});
	expect(accountRequestContracts.resetPassword.schema).toMatchObject({
		required: ['password'],
		properties,
	});
});

test('login and token proofs preserve short and long passwords exactly', () => {
	const email = 'Member@EXAMPLE.com';

	for (const password of [' \t ', ' 📦 ', ' e\u0301 ', 'a'.repeat(1024), '📦'.repeat(1024)]) {
		expect(parseLoginCredentials({ email, password }).password).toBe(password);
		expect(parseTokenCredentials({ email, password }).password).toBe(password);
	}

	for (const password of ['', 'a'.repeat(1025), '📦'.repeat(1025), 'abcdefgh\0', '\ud800']) {
		expect(() => parseLoginCredentials({ email, password })).toThrow();
		expect(() => parseTokenCredentials({ email, password })).toThrow();
	}
});

test('credential management requires a password and an unambiguous revocation handle', () => {
	const password = 'secret';

	const device = 'a'.repeat(32);

	expect(parseCredentialManagement({ password }).device).toBeUndefined();
	expect(parseCredentialManagement({ password, revoke: 'token:12' }).tokenId).toBe(12);
	expect(parseCredentialManagement({ password, revoke: `device:${device}` }).device).toBe(device);
	expect(() => parseCredentialManagement({})).toThrow();
	expect(parseCredentialManagement({}, true).password).toBeUndefined();
	expect(() => parseCredentialManagement({ password: 12 }, true)).toThrow();
	expect(() => parseCredentialManagement({ password: 'a'.repeat(1025) }, true)).toThrow();

	for (const revoke of ['token:0', 'token:1.5', 'device:123', 'all', '']) {
		expect(() => parseCredentialManagement({ password, revoke })).toThrow();
	}
});

test('credential management validates malformed passwords and keeps confirmation mode optional', async () => {
	for (const [payload, description] of [
		[{}, '"password" is required.'],
		[{ password: null }, '"password" is required.'],
		[{ password: '' }, '"password" is required.'],
		[{ password: 123 }, '"password" must be a string.'],
		[{ password: 'malformed\0password' }, '"password" must not contain a NUL character.'],
		[{ password: '\ud800' }, '"password" must be well-formed Unicode.'],
	] as const) {
		await expect(
			Promise.resolve().then(() => parseCredentialManagement(payload)),
		).rejects.toMatchObject({
			status: 422,
			message: 'The given data was invalid.',
			details: { password: [description] },
		});
	}

	const command = { password: ' current password ', tokenId: 7, device: undefined };

	expect(parseCredentialManagement({ password: ' current password ', revoke: 'token:7' })).toEqual(
		command,
	);
	expect(
		parseCredentialManagement({ password: ' current password ', revoke: 'token:7' }, true),
	).toEqual(command);
	const confirmed = parseCredentialManagement({ revoke: 'token:7' }, true);

	expect(confirmed.password).toBeUndefined();
	expect(confirmed.tokenId).toBe(7);
	expect(confirmed.device).toBeUndefined();
});

test('personal tokens default to identity only and cannot exceed current grants', () => {
	const login = { email: 'member@example.com', password: 'secret' };

	expect(parseTokenCredentials(login)).toEqual({
		...login,
		mfa_code: undefined,
		tokenName: 'api',
		abilities: [],
	});

	const request = parseTokenCredentials({
		...login,
		token_name: '  Mobile  ',
		abilities: ['orders:read', 'orders:read'],
	});

	expect(request.tokenName).toBe('Mobile');
	expect(request.abilities).toEqual(['orders:read']);
	expect(grantTokenAbilities(request.abilities, ['*'])).toEqual(['orders:read']);
	expect(grantTokenAbilities(request.abilities, ['orders:read'])).toEqual(['orders:read']);
	expect(() => grantTokenAbilities(request.abilities, ['orders:write'])).toThrow();

	for (const abilities of [null, 'read', ['*'], [1], [''], Array(65).fill('read')]) {
		expect(() => parseTokenCredentials({ ...login, abilities })).toThrow();
	}

	for (const token_name of [' ', 'two\nlines', 'x'.repeat(81)]) {
		expect(() => parseTokenCredentials({ ...login, token_name })).toThrow();
	}
});

test('token credentials accept only positive safe whole numbers for optional expiry', () => {
	const login = { email: 'member@example.com', password: 'secret' };

	for (const expires_in_days of [null, '1', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
		expect(() => parseTokenCredentials({ ...login, expires_in_days })).toThrow(
			'Expected a positive whole number of days for token expiry.',
		);
	}

	for (const expires_in_days of [1, Number.MAX_SAFE_INTEGER]) {
		expect(parseTokenCredentials({ ...login, expires_in_days }).expiresInDays).toBe(
			expires_in_days,
		);
	}
});

test('valid credential parsers normalize registration and reset identities', () => {
	expect(
		parseRegisterCredentials({
			name: 'Member',
			email: 'Member@EXAMPLE.com',
			password: 'long-password',
		}),
	).toEqual({ name: 'Member', email: 'member@example.com', password: 'long-password' });
	expect(parseForgotPasswordEmail({ email: 'Member@EXAMPLE.com' })).toBe('member@example.com');
	expect(
		parseLoginCredentials({ email: 'member@example.com', password: 'password', mfa_code: '123456' })
			.mfa_code,
	).toBe('123456');
});
