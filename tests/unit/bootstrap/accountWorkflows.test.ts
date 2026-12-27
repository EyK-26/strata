import { expect, test } from 'bun:test';

import {
	ACCOUNT_MAIL_MAX_IN_FLIGHT,
	accountMailMaxPending,
	accountRequestContracts,
	authenticatePasswordAccount,
	completeAccountToken,
	createAccountMailDispatcher,
	deliverPasswordResetMail,
	grantTokenAbilities,
	parseCredentialManagement,
	parseForgotPasswordEmail,
	parseLoginCredentials,
	parseRegisterCredentials,
	parseTokenCredentials,
	prepareAccountMail,
	registerAccount,
	requestAccountMail,
	withLoginAccount,
} from '#bootstrap/auth/accountWorkflows';
import { createMetricsRoutes } from '#bootstrap/metricsRoutes';
import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { hashPassword } from '#core/auth/password';
import { resolveTokenPepper } from '#core/auth/tokenHash';
import { createMfaSecretCodec } from '#core/crypto/mfaSecret';
import { createDatabaseBindings } from '#core/database/bindings';
import { isUniqueConstraintError, PersistenceError } from '#core/database/errors';
import { ConflictError } from '#core/errors/http';
import { runWithLogger } from '#core/logging/logger';
import { createApplication } from '#core/runtime/application';
import { hashRecoveryCode } from '#core/security/recoveryCodes';

import { UNOPENED_POSTGRES } from '../../helpers/isolatedPostgres';

test('login rechecks the account email after locking and passes the locked scope', async () => {
	const ports = { tenant: 7, signal: new AbortController().signal };

	const child = { ...ports };

	const result = await withLoginAccount(
		ports,
		'member@example.com',
		(supplied) => {
			expect(supplied).toBe(ports);

			return { findByEmail: async () => ({ id: 4, email: 'member@example.com' }) };
		},
		async (supplied, id, work) => {
			expect(supplied).toBe(ports);
			expect(id).toBe(4);

			return work({ id, email: 'changed@example.com' }, child);
		},
		async (account, scoped) => {
			expect(account).toBeNull();
			expect(scoped).toBe(child);
			expect(scoped.signal).toBe(ports.signal);

			return 'denied';
		},
	);

	expect(result).toBe('denied');
});

test('a missing login account takes the same lookup and locked read as an existing one', async () => {
	const trace = async (found: { id: number; email: string } | null) => {
		const calls: string[] = [];

		const ports = { tenant: 9 };

		const child = { ...ports };

		const result = await withLoginAccount(
			ports,
			'member@example.com',
			(supplied) => {
				expect(supplied).toBe(ports);

				return {
					findByEmail: async () => {
						calls.push('lookup');

						return found;
					},
				};
			},
			async (supplied, id, work) => {
				expect(supplied).toBe(ports);
				calls.push('lock');
				expect(id).toBe(found?.id ?? 2_147_483_647);

				// Even a row that happens to hold the decoy id never reaches the operation.
				return work({ id, email: 'member@example.com' }, child);
			},
			async (account, scoped) => {
				calls.push('operation');
				expect(scoped).toBe(child);

				return account;
			},
		);

		return { calls, result };
	};

	const existing = await trace({ id: 4, email: 'member@example.com' });

	const missing = await trace(null);

	expect(existing.result).toEqual({ id: 4, email: 'member@example.com' });
	expect(missing.result).toBeNull();
	expect(missing.calls).toEqual(['lookup', 'lock', 'operation']);
	expect(missing.calls).toEqual(existing.calls);
});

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

test('registration only neutralizes verified uniqueness races after transaction unwind', async () => {
	const order: string[] = [];

	const failure = new Error('duplicate');

	const result = await registerAccount({}, 'member@example.com', {
		write: async (ports, _id, work) => work(ports),
		transaction: async (ports, work) => {
			try {
				return await work(ports);
			} finally {
				order.push('rollback');
			}
		},
		create: async () => {
			throw failure;
		},
		isUniqueViolation: (error) => error === failure,
		accountExists: async () => {
			order.push('readback');

			return true;
		},
	});

	expect(result).toBeUndefined();
	expect(order).toEqual(['rollback', 'readback']);
});

/** Registration as the account workflows compose it: the neutral classifier and a readback. */
async function registerWithFailure(failure: unknown, accountExists: boolean) {
	let readbacks = 0;

	const outcome = await registerAccount({}, 'account@example.test', {
		write: async (ports, _identifier, work) => work(ports),
		transaction: async (ports, work) => work(ports),
		create: async () => {
			throw failure;
		},
		isUniqueViolation: isUniqueConstraintError,
		accountExists: async (_ports, email) => {
			expect(email).toBe('account@example.test');
			readbacks++;

			return accountExists;
		},
	}).then(
		(value) => ({ ok: true as const, value }),
		(error: unknown) => ({ ok: false as const, error }),
	);

	return { outcome, readbacks };
}

for (const accountExists of [true, false]) {
	test(`signup neutralizes a unique failure only with account readback: ${accountExists}`, async () => {
		const failure = new PersistenceError('DATABASE_UNIQUE_CONSTRAINT');

		const { outcome, readbacks } = await registerWithFailure(failure, accountExists);

		expect(readbacks).toBe(1);
		expect(outcome).toEqual(
			accountExists ? { ok: true, value: undefined } : { ok: false, error: failure },
		);
	});
}

for (const [name, failure] of [
	['nonunique persistence', new PersistenceError('DATABASE_NOT_NULL_CONSTRAINT')],
	['domain conflict', new ConflictError('Account conflict')],
	['unrelated opaque', Symbol('unrelated')],
] as const) {
	test(`signup propagates ${name} failure without account readback`, async () => {
		const { outcome, readbacks } = await registerWithFailure(failure, true);

		expect(readbacks).toBe(0);
		expect(outcome).toEqual({ ok: false, error: failure });
	});
}

test('signed token action keeps consume and mutation in the same transaction scope', async () => {
	const parent = { scope: 'parent' },
		child = { scope: 'transaction' };

	const failure = new Error('update failed');

	let rolledBack = false;

	await expect(
		completeAccountToken(parent, new Request('http://app.test/reset?token=secret'), 'reset', {
			transaction: async (_ports, work) => {
				try {
					return await work(child);
				} catch (error) {
					rolledBack = true;
					throw error;
				}
			},
			consume: async (ports) => {
				expect(ports).toBe(child);

				return 4;
			},
			update: async (ports, id) => {
				expect(ports).toBe(child);
				expect(id).toBe(4);
				throw failure;
			},
		}),
	).rejects.toBe(failure);
	expect(rolledBack).toBe(true);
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

test('locked login carries the unchanged record into its bound operation', async () => {
	const parent = { tenant: 7 },
		child = { tenant: 7 };

	const user = { id: 4, email: 'member@example.com' };

	await withLoginAccount(
		parent,
		user.email,
		() => ({ findByEmail: async () => user }),
		async (_ports, _id, work) => work(user, child),
		async (record, ports) => {
			expect(record).toBe(user);
			expect(ports).toBe(child);
		},
	);
});

test('password account checks deny bad credentials and inactive accounts before recovery persistence', async () => {
	const password = await hashPassword('long-password');

	const user = {
		password,
		is_active: true,
		auth_version: 0,
		mfa_enabled: false,
		mfa_secret: null,
		mfa_recovery_codes: null,
	};

	const secrets = createMfaSecretCodec({ APP_ENV: 'local' }, { required: false });

	let persisted = 0;

	const persist = async () => {
		persisted++;
	};

	expect(
		await authenticatePasswordAccount(null, 'long-password', undefined, secrets, persist, {
			tokenPepper: resolveTokenPepper(process.env),
		}),
	).toEqual({ ok: false, error: 'invalid_credentials' });
	expect(
		await authenticatePasswordAccount(user, 'wrong', undefined, secrets, persist, {
			tokenPepper: resolveTokenPepper(process.env),
		}),
	).toEqual({
		ok: false,
		error: 'invalid_credentials',
	});
	expect(
		await authenticatePasswordAccount(
			{ ...user, is_active: false },
			'long-password',
			undefined,
			secrets,
			persist,
			{ tokenPepper: resolveTokenPepper(process.env) },
		),
	).toMatchObject({ ok: false, error: 'account_inactive' });
	expect(
		await authenticatePasswordAccount(
			{ ...user, mfa_enabled: true },
			'long-password',
			undefined,
			secrets,
			persist,
			{ tokenPepper: resolveTokenPepper(process.env) },
		),
	).toMatchObject({ ok: false, error: 'mfa_required' });
	expect(persisted).toBe(0);
	const result = await authenticatePasswordAccount(
		user,
		'long-password',
		undefined,
		secrets,
		async (account, hash) => {
			expect(account).toBe(user);
			expect(hash).toBeUndefined();
			persisted++;
		},
		{ tokenPepper: resolveTokenPepper(process.env) },
	);

	expect(result).toEqual({ ok: true, user });
	expect(persisted).toBe(1);
	const consumed = hashRecoveryCode('recovery-code', resolveTokenPepper(process.env));

	const mfaUser = { ...user, mfa_enabled: true, mfa_recovery_codes: JSON.stringify([consumed]) };

	expect(
		await authenticatePasswordAccount(
			mfaUser,
			'long-password',
			'recovery-code',
			secrets,
			async (account, hash) => {
				expect(account).toBe(mfaUser);
				expect(hash).toBe(consumed);
			},
			{ tokenPepper: resolveTokenPepper(process.env) },
		),
	).toMatchObject({ ok: true, consumedRecoveryHash: consumed });
});

test('successful registration returns transaction result without a race readback', async () => {
	const parent = { scope: 'parent' },
		locked = { scope: 'locked' },
		child = { scope: 'transaction' };

	const saved = { id: 7 };

	const result = await registerAccount(parent, 'member@example.com', {
		write: async (ports, id, work) => {
			expect(ports).toBe(parent);
			expect(id).toBe('member@example.com');

			return work(locked);
		},
		transaction: async (ports, work) => {
			expect(ports).toBe(locked);

			return work(child);
		},
		create: async (ports) => {
			expect(ports).toBe(child);

			return saved;
		},
		isUniqueViolation: () => {
			throw new Error('unexpected classifier');
		},
		accountExists: async () => {
			throw new Error('unexpected readback');
		},
	});

	expect(result).toBe(saved);
});

test('signed token action skips absent tokens and commits successful mutation in its child', async () => {
	for (const userId of [null, 4]) {
		const ports = { scope: 'parent' },
			child = { scope: 'transaction' };

		const request = new Request('http://app.test/reset');

		let mutations = 0;

		const result = await completeAccountToken(ports, request, 'reset', {
			transaction: async (_ports, work) => work(child),
			consume: async (scoped, supplied, purpose) => {
				expect(scoped).toBe(child);
				expect(supplied).toBe(request);
				expect(purpose).toBe('reset');

				return userId;
			},
			update: async (scoped, id) => {
				expect(scoped).toBe(child);

				if (userId === null) {
					throw new Error('Missing token must not mutate an account');
				}

				expect(id).toBe(userId);
				mutations++;
			},
		});

		expect(result).toBe(userId);
		expect(mutations).toBe(userId === null ? 0 : 1);
	}
});

test('signed account mail waits for scoped token persistence before signing its secret', async () => {
	const ports = { tenant: 7 };

	const order: string[] = [];

	const before = Date.now();

	const mail = await prepareAccountMail(
		ports,
		{
			to: 'member@example.com',
			subject: 'Verify your email',
			path: '/verify',
			purpose: 'verify',
			userId: 4,
			extra: { id: '4' },
		},
		{
			issue: () => ({ plain: 'secret', hash: 'stored-hash' }),
			store: async (scoped, token) => {
				expect(scoped).toBe(ports);
				expect(token).toMatchObject({ purpose: 'verify', userId: 4, hash: 'stored-hash' });
				expect(token.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 3600000);
				await Promise.resolve();
				order.push('persisted');
			},
			sign: (path, ttl, parameters) => {
				expect(order).toEqual(['persisted']);
				expect(path).toBe('/verify');
				expect(ttl).toBe(3600);
				expect(parameters).toEqual({ id: '4', token: 'secret' });

				return 'https://app.test/signed';
			},
		},
	);

	expect(mail).toEqual({
		to: 'member@example.com',
		subject: 'Verify your email',
		body: 'Verify your email\n\nhttps://app.test/signed\n',
	});
	const failed = new Error('token write failed');

	await expect(
		prepareAccountMail(
			ports,
			{
				to: 'member@example.com',
				subject: 'Verify your email',
				path: '/verify',
				purpose: 'verify',
				userId: 4,
			},
			{
				issue: () => ({ plain: 'secret', hash: 'hash' }),
				store: async () => {
					throw failed;
				},
				sign: () => {
					throw new Error('must not sign an unpersisted token');
				},
			},
		),
	).rejects.toBe(failed);
});

test('prepared login verification rejects changed passwords and uses fresh account state', async () => {
	const password = await hashPassword('prepared-password');

	const user = {
		id: 4,
		email: 'member@example.com',
		password,
		is_active: true,
		auth_version: 0,
		mfa_enabled: false,
		mfa_secret: null,
		mfa_recovery_codes: null,
	};

	const secrets = createMfaSecretCodec({ APP_ENV: 'local' }, { required: false });

	for (const change of ['none', 'password', 'inactive', 'deleted'] as const) {
		const result = await withLoginAccount(
			{},
			user.email,
			() => ({ findByEmail: async () => user }),
			async (_ports, _id, work) =>
				work(
					change === 'deleted'
						? null
						: {
								...user,
								password: change === 'password' ? 'changed-hash' : password,
								is_active: change !== 'inactive',
							},
					{},
				),
			(record, _ports, verification) =>
				authenticatePasswordAccount(
					record,
					'prepared-password',
					undefined,
					secrets,
					async () => {},
					{ verification, tokenPepper: resolveTokenPepper(process.env) },
				),
			'prepared-password',
		);

		expect(result).toMatchObject(
			change === 'none'
				? { ok: true }
				: {
						ok: false,
						error: change === 'inactive' ? 'account_inactive' : 'invalid_credentials',
					},
		);
	}

	const missing = await withLoginAccount(
		{},
		user.email,
		() => ({ findByEmail: async (): Promise<typeof user | null> => null }),
		// A decoy row under the missing-account lock id still yields invalid credentials.
		async (_ports, id, work) => work({ ...user, id }, {}),
		(record, _ports, verification) =>
			authenticatePasswordAccount(record, 'prepared-password', undefined, secrets, async () => {}, {
				verification,
				tokenPepper: resolveTokenPepper(process.env),
			}),
		'prepared-password',
	);

	expect(missing).toEqual({ ok: false, error: 'invalid_credentials' });
});

test('mail admission precedes reset lookup and binds verification to current account state', async () => {
	const request = new Request('https://example.test/mail');

	const email = 'user@example.test';

	const actor = { id: 7, authVersion: 3 };

	const refusal = new Response(null, { status: 429 });

	const scope = { locked: true };

	const issued: unknown[] = [];

	const account = { id: 7, role: 'member', email, auth_version: 3, is_active: true };

	let current: (typeof account & { email_verified_at?: string }) | null = account;

	let limited = true;

	let known = true;

	let lookups = 0;

	const send = (target: Parameters<typeof requestAccountMail>[1]) =>
		requestAccountMail<typeof scope>(request, target, {
			admit: async (input, address) => {
				expect(input).toBe(request);
				expect(address).toBe(email);

				return limited ? refusal : undefined;
			},
			lookup: async (address) => {
				lookups++;
				expect(address).toBe(email);

				return known ? account : null;
			},
			lock: async (id, work) => {
				expect(id).toBe(account.id);

				return work(current, scope);
			},
			issue: async (child, ...message) => {
				expect(child).toBe(scope);
				issued.push(message);
			},
		});

	expect(await send(email)).toBe(refusal);
	expect(await send(actor)).toBe(refusal);
	expect(lookups).toBe(0);
	limited = false;
	known = false;
	expect(await send(email)).toBeUndefined();
	known = true;
	for (current of [
		null,
		{ ...account, is_active: false },
		{ ...account, email: 'changed@example.test' },
	]) {
		expect(await send(email)).toBeUndefined();
	}

	current = { ...account, is_active: false };
	await expect(send(actor)).rejects.toThrow('Account changed');
	current = account;
	// A principal without an epoch, as JavaScript or a resolver that projects none supplies it.
	await expect(send({ id: 7 } as Parameters<typeof send>[0])).rejects.toThrow('Account changed');
	await expect(send({ ...actor, authVersion: 2 })).rejects.toThrow('Account changed');
	current = { ...account, email_verified_at: '2026-01-01' };
	expect(await send(actor)).toBeUndefined();
	expect(issued).toEqual([]);
	expect(await send(email)).toBeUndefined();
	current = account;
	expect(await send(actor)).toBeUndefined();
	expect(issued).toEqual([
		[7, email, false],
		[7, email, true],
	]);
});

test('password reset delivery logs only safe codes and remains neutral if logging fails', async () => {
	const message = { to: 'private@example.test', subject: 'Reset', body: 'private signed link' };

	const sent: unknown[] = [];

	await deliverPasswordResetMail(
		{
			send: async (mail) => {
				sent.push(mail);
			},
		},
		message,
	);
	expect(sent).toEqual([message]);

	const logs: unknown[] = [];

	const failure = Object.assign(new Error(message.body), {
		code: 'SMTP_CONNECTION_FAILED',
		cause: { code: message.to },
	});

	await runWithLogger(
		{
			info() {},
			debug() {},
			warn() {},
			error(...args) {
				logs.push(args);
				throw new Error('Logger unavailable');
			},
		},
		() =>
			deliverPasswordResetMail(
				{
					send: async () => {
						throw failure;
					},
				},
				message,
			),
	);
	expect(logs).toEqual([
		['Password reset mail delivery failed', { codes: ['SMTP_CONNECTION_FAILED'] }],
	]);
});

test('password reset work is bounded and application shutdown drains accepted tasks', async () => {
	const application = createApplication({
		providers: [],
		services: createDatabaseBindings({
			default: 'main',
			connections: { main: UNOPENED_POSTGRES },
		}),
	});

	await application.start();
	const invoke = createPersistenceInvocation(application, 'main');

	const logs: unknown[] = [];

	const dispatch = createAccountMailDispatcher(
		invoke,
		{
			error(...args) {
				logs.push(args);
				throw new Error('Logger unavailable');
			},
			warn(...args) {
				logs.push(args);
				throw new Error('Logger unavailable');
			},
		},
		{ maxPending: 32 },
	);

	const release = Promise.withResolvers<void>();

	const placesTaken = Promise.withResolvers<void>();

	let entered = 0;

	let finished = 0;

	const work = async () => {
		if (++entered === ACCOUNT_MAIL_MAX_IN_FLIGHT) {
			placesTaken.resolve();
		}

		await release.promise;
		finished++;

		if (finished === 1) {
			throw new Error('private account details');
		}
	};

	try {
		for (let index = 0; index < 33; index++) {
			dispatch(1, work);
		}

		expect(entered).toBe(0);
		expect(dispatch.snapshot()).toEqual({
			pending: 32,
			maxPending: 32,
			dropped: 1,
		});
		expect(logs).toEqual([
			[
				'Account mail dispatcher full; mail dropped',
				{ maxPending: 32, strata_account_mail_dropped_total: 1 },
			],
		]);
		await placesTaken.promise;

		let stopped = false;

		const stopping = application.stop().then((result) => {
			stopped = true;

			return result;
		});

		// Let shutdown run every step it can before the gated work is released.
		for (let turn = 0; turn < 1000; turn++) {
			await Promise.resolve();
		}

		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(stopped).toBe(false);
		expect(finished).toBe(0);
		let settled = false;

		const settling = dispatch.settled().then(() => {
			settled = true;
		});

		await Promise.resolve();
		expect(settled).toBe(false);
		release.resolve();
		await settling;
		expect(finished).toBe(32);
		await stopping;
		await application.completion;
		expect(entered).toBe(32);
		expect(finished).toBe(32);
		expect(dispatch.snapshot()).toEqual({
			pending: 0,
			maxPending: 32,
			dropped: 1,
		});
		// No production flag was given, so the message stays out of the log.
		expect(logs.slice(1)).toEqual([
			['Account mail work unavailable', { codes: [], error: 'Error' }],
		]);

		const refused = Promise.withResolvers<void>();

		dispatch(1, async () => {
			throw new Error('Cannot start work after shutdown.');
		});
		await Promise.resolve().then(() => refused.resolve());
		await refused.promise;
		expect(logs).toHaveLength(3);
	} finally {
		release.resolve();
		await application.stop();
	}
});

test('a failed reset logs why outside production, and only its kind in production', async () => {
	for (const [production, logged] of [
		[false, { codes: [], error: 'TypeError', message: 'No host serves the workspace.' }],
		[true, { codes: [], error: 'TypeError' }],
	] as const) {
		const report = Promise.withResolvers<unknown>();

		const dispatch = createAccountMailDispatcher(
			async () => {
				throw new TypeError('No host serves the workspace.');
			},
			{ error: (_message, context) => report.resolve(context), warn() {} },
			{ production },
		);

		dispatch(1, async () => {});
		expect(await report.promise).toEqual(logged);
	}
});

test('account mail work runs as a draining system command for its tenant', async () => {
	const calls: unknown[] = [];

	const done = Promise.withResolvers<void>();

	const dispatch = createAccountMailDispatcher(
		async (envelope, work, options) => {
			calls.push([envelope, options]);
			const result = await work({} as never);

			done.resolve();

			return result;
		},
		{ error() {}, warn() {} },
	);

	dispatch(7, async () => {});
	await done.promise;
	// Without drainOnStop, application shutdown would cancel the accepted reset's database work.
	expect(calls).toEqual([
		[
			{
				kind: 'command',
				tenant: { id: 7 },
				actor: { kind: 'system', policy: 'auth.account-mail' },
			},
			{ drainOnStop: true },
		],
	]);
});

test("account-specific reset work never starts in the caller's microtask continuation", async () => {
	const application = createApplication({
		providers: [],
		services: createDatabaseBindings({
			default: 'main',
			connections: { main: UNOPENED_POSTGRES },
		}),
	});

	await application.start();

	try {
		const dispatch = createAccountMailDispatcher(createPersistenceInvocation(application, 'main'), {
			error() {},
			warn() {},
		});

		const entered = Promise.withResolvers<void>();

		let started = false;

		dispatch(1, async () => {
			started = true;
			entered.resolve();
		});

		// The handler finishes its neutral response in microtasks; the reset waits for the event loop.
		for (let turn = 0; turn < 1000; turn++) {
			await Promise.resolve();
		}

		expect(started).toBe(false);
		await entered.promise;
		expect(started).toBe(true);
	} finally {
		await application.stop();
	}
});

test('the bound is configurable, and drops are counted with a rate-limited warning', async () => {
	const warnings: unknown[] = [];

	let now = 0;

	const release = Promise.withResolvers<void>();

	const dispatch = createAccountMailDispatcher(
		async (_envelope, work) => await work({} as never),
		{
			error() {
				throw new Error('No accepted reset fails here.');
			},
			warn: (...args) => warnings.push(args),
		},
		{ maxPending: 2, now: () => now },
	);

	const gated = async () => {
		await release.promise;
	};

	dispatch(1, gated);
	dispatch(1, gated);
	expect(dispatch.snapshot()).toEqual({
		pending: 2,
		maxPending: 2,
		dropped: 0,
	});

	for (const at of [0, 1, 29_999, 30_000, 30_001, 60_000]) {
		now = at;
		dispatch(1, async () => {
			throw new Error('A dropped reset never runs.');
		});
	}

	expect(dispatch.snapshot()).toEqual({
		pending: 2,
		maxPending: 2,
		dropped: 6,
	});
	// One warning per 30 seconds, carrying the running total and no account data.
	expect(warnings).toEqual([
		[
			'Account mail dispatcher full; mail dropped',
			{ maxPending: 2, strata_account_mail_dropped_total: 1 },
		],
		[
			'Account mail dispatcher full; mail dropped',
			{ maxPending: 2, strata_account_mail_dropped_total: 4 },
		],
		[
			'Account mail dispatcher full; mail dropped',
			{ maxPending: 2, strata_account_mail_dropped_total: 6 },
		],
	]);

	const metrics = createMetricsRoutes({
		authorization: { production: false },
		accountMail: dispatch,
	});

	const body = await (await metrics['/metrics'](new Request('http://localhost/metrics'))).text();

	expect(body).toContain('# TYPE strata_account_mail_dropped_total counter');
	expect(body).toContain('strata_account_mail_dropped_total 6\n');
	expect(body).toContain('strata_account_mail_pending 2\n');
	expect(body).toContain('strata_account_mail_max_pending 2\n');
	release.resolve();

	for (const maxPending of [0, -1, 1.5, Number.NaN]) {
		expect(() =>
			createAccountMailDispatcher(
				async () => undefined as never,
				{ error() {}, warn() {} },
				{
					maxPending,
				},
			),
		).toThrow('Account mail maxPending must be a positive integer.');
	}

	const failing = createMetricsRoutes({
		authorization: { production: false },
		accountMail: {
			snapshot() {
				throw new Error('private');
			},
		},
	});

	expect(
		await (await failing['/metrics'](new Request('http://localhost/metrics'))).text(),
	).toContain('strata_account_mail_collector_success 0');
});

test('account mail goes out a few at a time, in order of arrival, and all of it is waited for', async () => {
	const failures: unknown[] = [];

	const dispatch = createAccountMailDispatcher(async (_envelope, work) => await work({} as never), {
		error: (...args) => failures.push(args),
		warn() {},
	});

	const total = ACCOUNT_MAIL_MAX_IN_FLIGHT * 3;

	const gates = Array.from({ length: total }, () => Promise.withResolvers<void>());

	const started: number[] = [];

	let starts = Promise.withResolvers<void>();

	// Resets and written messages share the places, whether they succeed or not.
	gates.forEach(({ promise }, index) => {
		const work = async () => {
			started.push(index);
			starts.resolve();
			await promise;
		};

		if (index % 2) {
			dispatch.send(work);
		} else {
			dispatch(1, work);
		}
	});
	expect(dispatch.snapshot().pending).toBe(total);
	let settled = false;

	const settling = dispatch.settled().then(() => {
		settled = true;
	});

	const order = gates.map((_gate, index) => index);

	// A timer of zero after theirs: every place is taken by then.
	await Bun.sleep(1);
	expect(started).toEqual(order.slice(0, ACCOUNT_MAIL_MAX_IN_FLIGHT));

	for (const [index, gate] of gates.entries()) {
		starts = Promise.withResolvers<void>();

		if (index === 1) {
			gate.reject(new Error('The mail server refused it.'));
		} else {
			gate.resolve();
		}

		const next = ACCOUNT_MAIL_MAX_IN_FLIGHT + index + 1;

		if (next <= total) {
			// Each mail that ends lets exactly one more start.
			await starts.promise;
			expect(started).toEqual(order.slice(0, next));
			expect(settled).toBe(false);
		}
	}

	await settling;
	expect(started).toEqual(order);
	expect(dispatch.snapshot()).toEqual({ pending: 0, maxPending: 256, dropped: 0 });
	expect(failures).toEqual([['Account mail work unavailable', { codes: [], error: 'Error' }]]);

	// The places are free again.
	const later = Promise.withResolvers<void>();

	dispatch.send(async () => later.resolve());
	await later.promise;
});

test('ACCOUNT_MAIL_MAX_PENDING defaults to 256 and accepts 1 to 1024', () => {
	expect(accountMailMaxPending({})).toBe(256);
	expect(accountMailMaxPending({ ACCOUNT_MAIL_MAX_PENDING: '1' })).toBe(1);
	expect(accountMailMaxPending({ ACCOUNT_MAIL_MAX_PENDING: '1024' })).toBe(1024);
	for (const value of ['0', '1025', '-1', '12O', '1.5']) {
		expect(() => accountMailMaxPending({ ACCOUNT_MAIL_MAX_PENDING: value }), value).toThrow(
			'ACCOUNT_MAIL_MAX_PENDING',
		);
	}
});
