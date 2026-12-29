import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import { createHmac } from 'node:crypto';

import { SQL } from 'bun';

import { parseLoginCredentials, parseTokenCredentials } from '#bootstrap/auth/accountRequests';
import {
	type AccountRequestPorts,
	type AccountServicesOptions,
	createAccountServices,
	defineAccountDirectory,
	enterpriseIdentityBinding,
} from '#bootstrap/auth/accounts';
import { createHttpPersistence } from '#bootstrap/httpPersistence';
import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { runWithAuthContext } from '#core/auth/authContext';
import { hashPassword, verifyPassword } from '#core/auth/password';
import type { ExecutionPersistence } from '#core/contracts/persistence';
import { resolveFieldEncryptionKeyring } from '#core/crypto/fieldEncryption';
import { ValidationError } from '#core/errors/http';
import { Logger, runWithLogger } from '#core/logging/logger';
import type { MailMessage } from '#core/mail/mailer';
import { generateRecoveryCodes, hashRecoveryCode } from '#core/security/recoveryCodes';
import { AuthEvents } from '#core/security/securityEvents';
import { encodeBase32, generateTotp, generateTotpSecret } from '#core/security/totp';

import { ApiToken, AuthOneTimeToken } from '../../src/bootstrap/auth/accountModels';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { createAccountFlowSchema, User } from '../helpers/accountFlowFixture';
import { defined } from '../helpers/defined';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { createIsolatedPostgres, type IsolatedPostgres } from '../helpers/isolatedPostgres';
import { createNativePersistenceApplication } from '../helpers/nativePersistenceApplication';
import { openingRoute } from '../helpers/openingRoute';
import { createOperationsRole } from '../helpers/operationsRole';
import { memberRoute } from '../helpers/routeRules';

const secret = 'account-flows-integration-secret-0123456789';

const password = 'Flows!Password123';

const mails: MailMessage[] = [];

const events: unknown[] = [];

const dispatched: Promise<unknown>[] = [];

const admission = { refuse: false, reserve: true, refunds: 0 };

let isolated: IsolatedPostgres;

let admin: SQL;

let operations: Awaited<ReturnType<typeof createOperationsRole>>;

let owner: Awaited<ReturnType<typeof createNativePersistenceApplication>>;

let invoke: ReturnType<typeof createPersistenceInvocation>;

function established(workspace = 1): AccountRequestPorts['established'] {
	return {
		auth: { user: null, credentialSource: null },
		workspace: { id: workspace, slug: 'one' },
		memberships: [],
	};
}

function run<T>(work: (ports: AccountRequestPorts) => Promise<T>, workspace = 1): Promise<T> {
	return invoke(
		{ kind: 'command', actor: { kind: 'system', policy: 'fixture.account-flows' } },
		(ports: ExecutionPersistence) => work({ ...ports, established: established(workspace) }),
	);
}

const refused = new Response('slow down', { status: 429 });

const options: AccountServicesOptions = {
	environment: {
		APP_ENV: 'test',
		APP_URL: 'http://app.test',
		TOKEN_HASH_PEPPER: secret,
		OIDC_ISSUER: 'https://directory.example.test',
		OIDC_CLIENT_ID: 'fixture-client',
		OIDC_CLIENT_SECRET: secret,
		OIDC_REDIRECT_URI: 'https://app.test/auth/oidc/callback',
		KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
	},
	production: false,
	allowDevHeaders: false,
	sessionSecret: secret,
	signatureSecret: secret,
	abilities: { admin: ['*'], member: ['read'] },
	roleAbilities: (role) => (role === 'admin' ? ['*'] : ['read']),
	authEvents: new AuthEvents({
		info: (_message: string, context?: Record<string, unknown>) => void events.push(context),
		warn: (_message: string, context?: Record<string, unknown>) => void events.push(context),
	}),
	credentialAdmission: async (_request, _account, reservation) => {
		if (admission.refuse) {
			return refused;
		}

		if (admission.reserve) {
			reservation?.(async () => {
				admission.refunds++;
			});
		}

		return undefined;
	},
	mail: { send: async (message) => void mails.push(message) },
	runInWorkspace: async () => {},
	dispatchAccountMail: Object.assign(
		(workspaceId: number, work: (ports: ExecutionPersistence) => Promise<void>) => {
			dispatched.push(
				invoke(
					{
						kind: 'command',
						workspace: { id: workspaceId },
						actor: { kind: 'system', policy: 'fixture.account-mail' },
					},
					work,
				),
			);
		},
		{ send: (work: () => Promise<unknown>) => void dispatched.push(work()) },
	),
};

function composeAccounts(encryptEmail: boolean) {
	const shared = {
		model: User,
		encryptEmail,
	} as const;

	const directory = defineAccountDirectory({
		...shared,
		workspaces: true,
		mfa: true,
		passkeys: true,
	});

	const services = createAccountServices(options, browserConfig, directory);

	return {
		directory,
		services,
		flows: services.workflows,
		// Token-only composition: no cookie session, no pending MFA proof, no workspace grants.
		tokenServices: createAccountServices(
			options,
			{
				cookie: false,
				token: true,
				guards: ['api'],
				workspaces: true,
				serverViews: false,
				registration: true,
			},
			directory,
		),
		// Session-only composition over a directory without MFA, workspaces or passkeys.
		sessionServices: createAccountServices(
			options,
			{
				cookie: true,
				token: false,
				guards: ['session'],
				oidc: true,
				workspaces: false,
				serverViews: true,
			},
			defineAccountDirectory({ ...shared, workspaces: false }),
		),
	};
}

const browserConfig = {
	cookie: true,
	token: true,
	guards: ['session', 'api'],
	workspaces: true,
	serverViews: true,
	workspaceGrants: { owner: ['workspace:manage'], admin: ['workspace:manage'], member: [] },
	registration: true,
	oidc: true,
} as const;

let composed: ReturnType<typeof composeAccounts>;

let directory: (typeof composed)['directory'];

let services: (typeof composed)['services'];

let flows: (typeof composed)['flows'];

let tokenServices: (typeof composed)['tokenServices'];

let sessionServices: (typeof composed)['sessionServices'];

/** The application the fixture writes and reads accounts through. */
function accountApplication(url: string) {
	return createNativePersistenceApplication({
		main: { url },
		models: [User, ApiToken, AuthOneTimeToken],
		accounts: {
			model: User,
			encryptEmail: directory.encryptEmail,
			emailWhere: (email) => services.accounts.emailWhere(email),
		},
		fieldKeys: () => resolveFieldEncryptionKeyring(options.environment)?.keyring,
	});
}

let sequence = 0;

async function createUser(
	values: Partial<{
		is_active: boolean;
		email_verified_at: Date | null;
		mfa: string;
		is_admin: boolean;
		membership: 'owner' | 'member' | null;
		password: string;
	}> = {},
) {
	const email = `flows-${++sequence}@example.test`;

	const hash = await hashPassword(values.password ?? password);

	const [row] = await admin.unsafe<{ id: number }[]>(
		`INSERT INTO users (name, email, email_lookup, password, is_admin, is_active, mfa_enabled, mfa_secret, email_verified_at)
		VALUES ('Flow', $1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
		[
			services.accounts.storedEmailColumns(email).email,
			lookup(email),
			hash,
			values.is_admin ?? false,
			values.is_active ?? true,
			values.mfa !== undefined,
			values.mfa === undefined ? null : services.mfaSecrets.protectMfaSecret(values.mfa),
			values.email_verified_at === undefined ? new Date() : values.email_verified_at,
		],
	);

	const id = Number(row?.id);

	if (values.membership !== null) {
		await admin.unsafe(
			"INSERT INTO workspace_memberships (workspace_id, user_id, role, status) VALUES (1, $1, $2, 'active')",
			[id, values.membership ?? 'member'],
		);
	}

	return { id, email };
}

async function userRow(id: number) {
	const [row] = await admin.unsafe<Record<string, unknown>[]>('SELECT * FROM users WHERE id=$1', [
		id,
	]);

	return row ?? {};
}

/** The stored lookup value of an address, as the account store writes it. */
function lookup(email: string) {
	return String(services.accounts.storedEmailColumns(email).email_lookup);
}

function request(path = '/', init: RequestInit = {}) {
	return new Request(`http://app.test${path}`, init);
}

function cookieOf(setCookie: string) {
	return setCookie.split(';')[0] ?? '';
}

function lastLink() {
	const link = mails.at(-1)?.body.trim().split('\n').at(-1);

	if (!link) {
		throw new Error('Missing mail link');
	}

	return link;
}

describe.each([false, true])('account flows with encryptEmail %s', (encryptEmail) => {
	beforeAll(async () => {
		({ directory, services, flows, tokenServices, sessionServices } =
			composeAccounts(encryptEmail));
		isolated = await createIsolatedPostgres('account_flows');
		admin = new SQL(postgresUrlOptions(isolated.url));
		await createAccountFlowSchema(admin);
		operations = await createOperationsRole(isolated.url);
		owner = await accountApplication(operations.url);
		invoke = createPersistenceInvocation(owner.application);
	});

	afterAll(async () => {
		// Reset work nothing awaited ends while its database is there, not in the next mode.
		await Promise.allSettled(dispatched.splice(0));

		try {
			await owner?.close();
		} finally {
			try {
				await admin?.close();
			} finally {
				await isolated?.drop();
				await operations?.drop();
			}
		}
	});

	test('a password reset proves the address of an unverified account alone', async () => {
		for (const verified of [false, true]) {
			const account = await createUser({
				mfa: generateTotpSecret(),
				email_verified_at: verified ? new Date() : null,
			});

			await admin.unsafe(`UPDATE users SET mfa_recovery_codes = 'kept' WHERE id = $1`, [
				account.id,
			]);
			const before = await userRow(account.id);

			mails.length = 0;
			await run((ports) =>
				flows.requestPasswordReset(ports, request(), account.email, { link: '/reset-password' }),
			);
			await Promise.all(dispatched.splice(0));

			const link = new URL(lastLink());

			expect(
				await run((ports) =>
					flows.resetPassword(ports, request(link.pathname + link.search), {
						email: account.email,
						password: 'Replacement!Password123',
					}),
				),
			).toEqual({ status: 'reset' });

			const after = await userRow(account.id);

			expect(after.email_verified_at).not.toBeNull();
			// Reading a mailbox does not stand in for the authenticator.
			expect(after.mfa_enabled).toBe(true);
			expect(after.mfa_secret).toBe(before.mfa_secret);
			expect(after.mfa_recovery_codes).toBe(before.mfa_recovery_codes);
		}
	});

	test('JSON sign-in maps every password outcome and refunds only challenges and successes', async () => {
		const { email } = await createUser();

		const mfa = generateTotpSecret();

		const enrolled = await createUser({ mfa });

		const inactive = await createUser({ is_active: false });

		admission.refuse = true;
		expect(await run((ports) => flows.signIn(ports, request(), { email, password }))).toEqual({
			status: 'refused',
			response: refused,
		});
		admission.refuse = false;
		admission.refunds = 0;
		expect(
			await run((ports) => flows.signIn(ports, request(), { email, password: 'wrong-password' })),
		).toEqual({ status: 'denied', error: 'invalid_credentials' });
		expect(
			await run((ports) => flows.signIn(ports, request(), { email: inactive.email, password })),
		).toEqual({ status: 'denied', error: 'account_inactive' });
		expect(admission.refunds).toBe(0);
		expect(
			await run((ports) => flows.signIn(ports, request(), { email: enrolled.email, password })),
		).toEqual({ status: 'denied', error: 'mfa_required' });
		expect(admission.refunds).toBe(1);
		expect(
			await run((ports) =>
				flows.signIn(ports, request(), { email: enrolled.email, password, mfa_code: '000000' }),
			),
		).toEqual({ status: 'denied', error: 'mfa_invalid' });

		// A recovery code stands in for the TOTP once, and is spent by the login it completes.
		const [recovery = ''] = generateRecoveryCodes();

		await admin.unsafe('UPDATE users SET mfa_recovery_codes=$1 WHERE id=$2', [
			JSON.stringify([hashRecoveryCode(recovery, secret)]),
			enrolled.id,
		]);
		for (const expected of ['signed-in', 'denied'] as const) {
			expect(
				(
					await run((ports) =>
						flows.signIn(ports, request(), { email: enrolled.email, password, mfa_code: recovery }),
					)
				).status,
			).toBe(expected);
		}

		admission.refunds = 1;

		const code = generateTotp(mfa);

		const signedIn = await run((ports) =>
			flows.signIn(ports, request(), { email: enrolled.email, password, mfa_code: code }),
		);

		expect(signedIn.status).toBe('signed-in');
		expect(admission.refunds).toBe(2);
		expect(String((await userRow(enrolled.id)).mfa_last_totp_step)).toMatch(/^\d+$/);
		// The accepted step is consumed: the same code cannot sign in again.
		await expect(
			run((ports) =>
				flows.signIn(ports, request(), { email: enrolled.email, password, mfa_code: code }),
			),
		).rejects.toMatchObject({ status: 422, code: 'mfa_invalid' });
		expect(admission.refunds).toBe(2);

		if (signedIn.status !== 'signed-in') {
			throw new Error('Expected a session');
		}

		const sessionCookie = cookieOf(signedIn.setCookie);

		expect(sessionCookie).toContain('=');
		// An admission that reserves nothing leaves nothing to refund.
		admission.reserve = false;
		expect((await run((ports) => flows.signIn(ports, request(), { email, password }))).status).toBe(
			'signed-in',
		);
		admission.reserve = true;
		expect(admission.refunds).toBe(2);
		const cleared = await run((ports) =>
			flows.signOut(ports, request('/', { headers: { cookie: sessionCookie } })),
		);

		expect(cleared).toContain('Max-Age=0');
		const redirect = await run((ports) =>
			flows.signOutBrowser(ports, request('/', { headers: { cookie: sessionCookie } }), '/bye'),
		);

		expect(redirect.headers.get('location')).toBe('/bye');
	});

	test('identity tokens omit workspace grants and workspace tokens require membership and held abilities', async () => {
		const member = await createUser();

		const outsider = await createUser({ membership: null });

		const credentials = { password, tokenName: 'cli', abilities: [] as string[] };

		admission.refuse = true;
		expect(
			(
				await run((ports) =>
					flows.issueToken(ports, request(), { ...credentials, email: member.email }),
				)
			).status,
		).toBe('refused');
		admission.refuse = false;
		expect(
			await run((ports) =>
				flows.issueToken(ports, request(), { ...credentials, email: member.email, password: 'no' }),
			),
		).toEqual({ status: 'denied', error: 'invalid_credentials' });
		const identity = await run((ports) =>
			flows.issueToken(ports, request(), { ...credentials, email: outsider.email }),
		);

		expect(identity.status).toEqual('issued');
		expect(
			(
				await admin.unsafe('SELECT workspace_id,abilities FROM api_tokens WHERE user_id=$1', [
					outsider.id,
				])
			)[0],
		).toMatchObject({ workspace_id: null, abilities: '[]' });
		expect(
			await run((ports) =>
				flows.issueToken(ports, request(), {
					...credentials,
					email: outsider.email,
					abilities: ['workspace:manage'],
				}),
			),
		).toEqual({ status: 'membership-required' });
		await expect(
			run((ports) =>
				flows.issueToken(ports, request(), {
					...credentials,
					email: member.email,
					abilities: ['workspace:manage'],
				}),
			),
		).rejects.toThrow('Requested token abilities are unavailable.');

		const issued = await run((ports) =>
			flows.issueToken(ports, request(), { ...credentials, email: member.email }),
		);

		if (issued.status !== 'issued') {
			throw new Error('Expected a token');
		}

		expect(issued.token).toStartWith('strp_');
		expect(issued.expiresAt.getTime()).toBeGreaterThan(Date.now());
		const [token] = await admin.unsafe<{ id: number; workspace_id: number; abilities: string }[]>(
			'SELECT id, workspace_id, abilities FROM api_tokens WHERE user_id=$1',
			[member.id],
		);

		expect(token).toMatchObject({ workspace_id: null, abilities: '[]' });

		// Without workspace grants the role abilities bound the token.
		const plain = await createUser();

		const ungoverned = await run((ports) =>
			tokenServices.workflows.issueToken(ports, request(), {
				...credentials,
				email: plain.email,
				abilities: ['read'],
			}),
		);

		expect(ungoverned.status).toBe('issued');

		// Bearer logout revokes only the presented token.
		await run((ports) => flows.revokeBearerToken(ports, null));
		await run((ports) => flows.revokeBearerToken(ports, { id: member.id, authVersion: 0 }));
		expect(
			await admin.unsafe('SELECT id FROM api_tokens WHERE user_id=$1', [member.id]),
		).toHaveLength(1);
		await run((ports) =>
			flows.revokeBearerToken(ports, { id: member.id, authVersion: 0, tokenId: token?.id }),
		);
		expect(
			await admin.unsafe('SELECT id FROM api_tokens WHERE user_id=$1', [member.id]),
		).toHaveLength(0);
		await run((ports) =>
			sessionServices.workflows.revokeBearerToken(ports, { id: 1, authVersion: 0, tokenId: 1 }),
		);
	});

	test('browser sign-in hands out a new CSRF token and redirects to the intended page or the MFA challenge', async () => {
		const { email } = await createUser();

		const mfa = generateTotpSecret();

		const enrolled = await createUser({ mfa });

		admission.refuse = true;
		expect(
			(await run((ports) => flows.signInBrowser(ports, request(), { email, password }))).status,
		).toBe('refused');
		admission.refuse = false;
		expect(
			await run((ports) => flows.signInBrowser(ports, request(), { email, password: 'wrong' })),
		).toEqual({ status: 'denied' });

		const signed = await run((ports) => flows.signInBrowser(ports, request(), { email, password }));

		expect(signed.status).toBe('signed-in');

		if (signed.status !== 'signed-in') {
			throw new Error('Expected a session');
		}

		expect(signed.response.headers.get('location')).toBe('/');
		expect(signed.response.headers.getSetCookie().join('\n')).toContain('Max-Age=0');
		// The browser gets a CSRF token of its own for the new session.
		expect(signed.response.headers.getSetCookie()).toContainEqual(
			expect.stringMatching(/^[^=;]*csrf[^=;]*=[^;]+/i),
		);

		const challenge = await run((ports) =>
			flows.signInBrowser(ports, request(), { email: enrolled.email, password }),
		);

		if (challenge.status !== 'challenge') {
			throw new Error('Expected an MFA challenge');
		}

		expect(challenge.response.headers.get('location')).toBe('/login/mfa');
		const pending = cookieOf(challenge.response.headers.get('set-cookie') ?? '');

		const pendingRequest = (body = '') =>
			request('/login/mfa', { method: 'POST', headers: { cookie: pending }, body });

		expect(await run((ports) => flows.hasPendingMfa(ports, pendingRequest()))).toBe(true);
		expect(await run((ports) => flows.hasPendingMfa(ports, request()))).toBe(false);

		// A proof for an account that no longer exists is not pending.
		const removed = await createUser({ mfa });

		const orphan = await run((ports) =>
			flows.signInBrowser(ports, request(), { email: removed.email, password }),
		);

		await admin.unsafe('DELETE FROM users WHERE id=$1', [removed.id]);
		expect(
			await run((ports) =>
				flows.hasPendingMfa(
					ports,
					request('/', {
						headers: {
							cookie: cookieOf(
								orphan.status === 'challenge'
									? (orphan.response.headers.get('set-cookie') ?? '')
									: '',
							),
						},
					}),
				),
			),
		).toBe(false);

		expect(
			(await run((ports) => flows.completeMfaChallenge(ports, request(), '123456'))).status,
		).toBe('restart');
		admission.refuse = true;
		expect(
			(await run((ports) => flows.completeMfaChallenge(ports, pendingRequest(), '123456'))).status,
		).toBe('refused');
		admission.refuse = false;
		expect(
			await run((ports) => flows.completeMfaChallenge(ports, pendingRequest(), '000000')),
		).toEqual({ status: 'invalid-code' });

		const code = generateTotp(mfa);

		const completed = await run((ports) =>
			flows.completeMfaChallenge(ports, pendingRequest(), ` ${code} `),
		);

		if (completed.status !== 'signed-in') {
			throw new Error('Expected a completed challenge');
		}

		// The browser gets a session and is told to drop the pending proof.
		expect(completed.response.headers.getSetCookie()).toContainEqual(
			expect.stringMatching(/_mfa_pending=;.*Max-Age=0/),
		);
		expect(completed.response.headers.getSetCookie().length).toBeGreaterThanOrEqual(3);

		// The code of an accepted challenge does not complete the next one.
		const second = await run((ports) =>
			flows.signInBrowser(ports, request(), { email: enrolled.email, password }),
		);

		if (second.status !== 'challenge') {
			throw new Error('Expected a second MFA challenge');
		}

		const secondPending = request('/login/mfa', {
			method: 'POST',
			headers: { cookie: cookieOf(second.response.headers.get('set-cookie') ?? '') },
		});

		await expect(
			run((ports) => flows.completeMfaChallenge(ports, secondPending, code)),
		).rejects.toMatchObject({ code: 'mfa_invalid' });

		// The proof is bound to the account epoch: a changed account restarts the login.
		await admin.unsafe('UPDATE users SET auth_version = auth_version + 1 WHERE id=$1', [
			enrolled.id,
		]);
		expect(await run((ports) => flows.hasPendingMfa(ports, pendingRequest()))).toBe(false);

		const restarted = await run((ports) =>
			flows.completeMfaChallenge(ports, pendingRequest(), generateTotp(mfa)),
		);

		expect(restarted.status).toBe('restart');
	});

	test('GitHub login provisions, claims unverified accounts and honours MFA', async () => {
		const profile = (email: string) => ({ email: ` ${email.toUpperCase()} `, name: 'Federated' });

		const fresh = `sso-${++sequence}@example.test`;

		expect(
			await run((ports) =>
				sessionServices.workflows.completeSsoLogin(ports, request(), profile(fresh), 'github'),
			),
		).toEqual({ status: 'not-provisioned' });

		const provisioned = await run((ports) =>
			flows.completeSsoLogin(ports, request(), profile(fresh), 'github'),
		);

		if (provisioned.status !== 'signed-in') {
			throw new Error('Expected the provider sign-in to create the account.');
		}

		// The provider proved the identity, so the sign-in confirms: there is no password to ask for.
		expect(provisioned.response.headers.getSetCookie().join('\n')).toContain(
			'strata_password_confirmed',
		);
		const [created] = await admin.unsafe<{ email_verified_at: Date | null; password: string }[]>(
			'SELECT email_verified_at, password FROM users WHERE email_lookup=$1',
			[lookup(fresh)],
		);

		expect(created?.email_verified_at).not.toBeNull();
		expect(created?.password).toBe('');

		// Password sign-in and password confirmation both refuse an account without a password.
		const [federated] = await admin.unsafe<{ id: number }[]>(
			'SELECT id FROM users WHERE email_lookup=$1',
			[lookup(fresh)],
		);

		for (const attempt of ['', password]) {
			expect(
				await run((ports) => flows.signIn(ports, request(), { email: fresh, password: attempt })),
			).toEqual({ status: 'denied', error: 'invalid_credentials' });
			expect(
				(
					await run((ports) =>
						flows.confirmPassword(
							ports,
							request(),
							{ id: federated?.id ?? 0, authVersion: 0 },
							attempt,
						),
					)
				).status,
			).toBe('incorrect');
		}

		// A provisioning write that fails for any reason but uniqueness propagates.
		await expect(
			run(
				(ports) =>
					flows.completeSsoLogin(
						ports,
						request(),
						{ ...profile(`sso-${++sequence}@example.test`), name: 'No text\0' },
						'github',
					),
				1,
			),
		).rejects.toThrow('NUL character');

		const inactive = await createUser({ is_active: false });

		expect(
			await run((ports) =>
				flows.completeSsoLogin(ports, request(), profile(inactive.email), 'github'),
			),
		).toEqual({ status: 'denied' });

		const unverified = await createUser({ email_verified_at: null, mfa: generateTotpSecret() });

		await admin.unsafe(
			"INSERT INTO auth_passkeys (id, user_id, name, public_key, counter, device_type, backed_up) VALUES ('pk-claim', $1, 'Laptop', 'key', 0, 'singleDevice', false)",
			[unverified.id],
		);
		const before = await userRow(unverified.id);

		const claimed = await run((ports) =>
			flows.completeSsoLogin(ports, request(), profile(unverified.email), 'github'),
		);

		expect(claimed.status).toBe('challenge');
		const after = await userRow(unverified.id);

		expect(before.password).not.toBe('');
		expect(after.password).toBe('');
		// The provider proves the address, not the authenticator.
		expect(after.mfa_enabled).toBe(true);
		expect(after.mfa_secret).toBe(before.mfa_secret);
		expect(Number(after.auth_version)).toBe(Number(before.auth_version) + 1);
		expect(after.email_verified_at).not.toBeNull();
		expect(
			await admin.unsafe('SELECT id FROM auth_passkeys WHERE user_id=$1', [unverified.id]),
		).toHaveLength(0);

		// Without MFA columns a claim signs in at once.
		const plainClaim = await createUser({ email_verified_at: null });

		expect(
			(
				await run((ports) =>
					sessionServices.workflows.completeSsoLogin(
						ports,
						request(),
						profile(plainClaim.email),
						'github',
					),
				)
			).status,
		).toBe('signed-in');
		expect((await userRow(plainClaim.id)).email_verified_at).not.toBeNull();

		const enrolled = await createUser({ mfa: generateTotpSecret() });

		const challenge = await run((ports) =>
			flows.completeSsoLogin(ports, request(), profile(enrolled.email), 'github'),
		);

		expect(challenge.status).toBe('challenge');

		// The address vanished between provisioning and its read: report it, never guess.
		const vanishing = createAccountServices(options, browserConfig, {
			...directory,
			bindAccounts: (...args: Parameters<typeof directory.bindAccounts>) => {
				const store = directory.bindAccounts(...args);

				return Object.freeze({
					...store,
					directory: (ports: Parameters<typeof store.directory>[0]) => ({
						...store.directory(ports),
						findByEmail: async () => null,
					}),
				});
			},
		});

		expect(
			await run((ports) =>
				vanishing.workflows.completeSsoLogin(
					ports,
					request(),
					profile(`sso-${++sequence}@example.test`),
					'github',
				),
			),
		).toEqual({ status: 'unavailable' });
	});

	test('closed sign-up admits a provider-vouched address invited to this workspace', async () => {
		const closed = createAccountServices(
			options,
			{ ...browserConfig, registration: false },
			directory,
		).workflows;

		const address = () => `invited-${++sequence}@example.test`;

		const invite = async (workspace: number, days: number) => {
			const email = address();

			await admin.unsafe(
				`INSERT INTO workspace_invitations (workspace_id, email_lookup, email, role, created_at, expires_at)
				VALUES ($1, $2, $3, 'member', NOW(), NOW() + make_interval(days => $4))`,
				[workspace, lookup(email), services.accounts.storedEmailColumns(email).email, days],
			);

			return email;
		};

		const profile = (email: string, providerUserId: string) => ({
			email,
			name: 'Federated',
			providerScope: JSON.stringify(['https://directory.example.test', 'fixture-client', '']),
			providerUserId,
		});

		const signIn = (email: string, mechanism: 'github' | 'oidc') =>
			run((ports) =>
				closed.completeSsoLogin(ports, request(), profile(email, `closed-${email}`), mechanism),
			);

		for (const mechanism of ['github', 'oidc'] as const) {
			for (const email of [address(), await invite(2, 1), await invite(1, -1)]) {
				expect(await signIn(email, mechanism)).toEqual({ status: 'not-provisioned' });
			}

			const email = await invite(1, 1);

			expect((await signIn(email, mechanism)).status).toBe('signed-in');
			// The invitation, not the sign-in, grants membership: revoking it still shuts them out.
			expect(
				await admin.unsafe(
					'SELECT 1 FROM workspace_memberships m JOIN users u ON u.id = m.user_id WHERE u.email_lookup = $1',
					[lookup(email)],
				),
			).toHaveLength(0);
		}

		// An invitation admits a password sign-up only through its link.
		const form = { name: 'Form', email: await invite(1, 1), password };

		expect(await run((ports) => closed.register(ports, request(), form))).toEqual({
			status: 'disabled',
		});
	});

	test('enterprise SSO follows its immutable binding and preserves local account ownership', async () => {
		const fresh = `enterprise-${++sequence}@example.test`;

		const renamed = `enterprise-${++sequence}@example.test`;

		const providerScope = JSON.stringify(['https://directory.example.test', 'fixture-client', '']);

		const profile = (email: string, providerUserId: string) => ({
			email,
			name: 'Directory User',
			providerScope,
			providerUserId,
		});

		const login = (email: string, subject: string, workspace = 1) =>
			run(
				(ports) => flows.completeSsoLogin(ports, request(), profile(email, subject), 'oidc'),
				workspace,
			);

		expect(
			await run((ports) =>
				sessionServices.workflows.completeSsoLogin(
					ports,
					request(),
					profile(fresh, 'new-account'),
					'oidc',
				),
			),
		).toEqual({ status: 'not-provisioned' });
		expect((await login(fresh, 'new-account')).status).toBe('signed-in');
		expect((await login(renamed, 'new-account')).status).toBe('signed-in');
		expect((await login(renamed, 'new-account', 2)).status).toBe('denied');
		expect((await login(fresh, 'other-subject')).status).toBe('not-provisioned');
		const stored = await admin.unsafe<{ password: string }[]>(
			'SELECT password FROM users WHERE email_lookup = $1',
			[lookup(fresh)],
		);

		expect([...stored]).toEqual([{ password: '' }]);
		// Having no password, the account is confirmed by the provider sign-in itself.
		const again = await login(fresh, 'new-account');

		expect('response' in again && again.response?.headers.getSetCookie().join()).toContain(
			'password_confirmed=v2.',
		);
		expect(
			await admin.unsafe('SELECT id FROM users WHERE email_lookup = $1', [lookup(renamed)]),
		).toHaveLength(0);

		const local = await createUser({ email_verified_at: null, mfa: generateTotpSecret() });

		const before = await userRow(local.id);

		expect((await login(local.email, 'verified-operator-link')).status).toBe('not-provisioned');
		expect(await userRow(local.id)).toEqual(before);
		const { bindingKey, providerKey } = enterpriseIdentityBinding(
			1,
			'oidc',
			providerScope,
			'verified-operator-link',
		);

		await admin.unsafe(
			'INSERT INTO auth_external_identities (binding_key, provider_key, workspace_id, user_id) VALUES ($1, $2, 1, $3)',
			[bindingKey, providerKey, local.id],
		);
		expect((await login(local.email, 'verified-operator-link')).status).toBe('challenge');
		await admin.unsafe('UPDATE users SET is_active = FALSE WHERE id = $1', [local.id]);
		expect((await login(local.email, 'verified-operator-link')).status).toBe('denied');
	});

	test('registration remains neutral after a committed verification mail failure and logs only safe diagnostics', async () => {
		const email = `delivery-${++sequence}@example.test`;

		const lines: string[] = [];

		const logger = new Logger('app', {
			errorDetails: false,
			sink: {
				write(line) {
					lines.push(line);
				},
			},
		});

		let sends = 0;

		const failing = createAccountServices(
			{
				...options,
				mail: {
					async send(message) {
						sends++;
						throw Object.assign(new Error(`${message.to} ${message.body}`), {
							code: 'SMTP_CONNECTION_FAILED',
							cause: { code: 'ECONNREFUSED' },
						});
					},
				},
			},
			browserConfig,
			directory,
		).workflows;

		const register = () =>
			runWithLogger(logger, () =>
				run((ports) =>
					failing.register(
						ports,
						request(),
						{ name: 'New', email, password },
						{ verificationLink: '/email/verify' },
					),
				),
			);

		expect(await register()).toEqual({ status: 'accepted' });
		await Promise.all(dispatched.splice(0));
		expect(await register()).toEqual({ status: 'accepted' });
		await Promise.all(dispatched.splice(0));
		expect(sends).toBe(2);
		expect(
			Array.from(
				await admin.unsafe('SELECT email_verified_at FROM users WHERE email_lookup=$1', [
					lookup(email),
				]),
			),
		).toEqual([{ email_verified_at: null }]);
		expect(
			lines.map((line) => JSON.parse(line)).filter((entry) => entry.level === 'error'),
		).toEqual([
			expect.objectContaining({
				message: 'Registration verification mail delivery failed',
				codes: ['SMTP_CONNECTION_FAILED', 'ECONNREFUSED'],
			}),
			expect.objectContaining({
				message: 'Registration notice mail delivery failed',
				codes: ['SMTP_CONNECTION_FAILED', 'ECONNREFUSED'],
			}),
		]);
		expect(lines.join('')).not.toContain(email);
		expect(lines.join('')).not.toContain('/email/verify');
	});

	test('registration answers before the mail server does, and limits the notice', async () => {
		const sent: string[] = [];

		const stalled = createAccountServices(
			{
				...options,
				mail: {
					send(message) {
						sent.push(message.subject);

						return new Promise<void>(() => {});
					},
				},
				// Its sends never settle, so this dispatcher waits for none of them.
				dispatchAccountMail: Object.assign(() => {}, {
					send: (work: () => Promise<unknown>) => void work(),
				}),
			},
			browserConfig,
			directory,
		).workflows;

		const register = (address: string) =>
			run((ports) =>
				stalled.register(
					ports,
					request(),
					{ name: 'N', email: address, password },
					{ verificationLink: '/email/verify' },
				),
			);

		const existing = await createUser();

		const free = `register-${++sequence}@example.test`;

		expect(await register(free)).toEqual({ status: 'accepted' });
		expect(await register(existing.email)).toEqual({ status: 'accepted' });
		expect(sent).toEqual(['Verify your email', 'You already have an account']);

		admission.refuse = true;
		expect(await register(existing.email)).toEqual({ status: 'accepted' });
		expect(sent).toHaveLength(2);
		admission.refuse = false;
	});

	test('the notice names the sign-in page of a front end of its own', async () => {
		const { register } = createAccountServices(
			options,
			{ ...browserConfig, links: { signIn: 'https://front.test/login' } },
			directory,
		).workflows;

		const { email } = await createUser();

		mails.length = 0;
		await run((ports) => register(ports, request(), { name: 'Again', email, password }));
		await Promise.all(dispatched.splice(0));
		expect(mails[0]?.body).toContain('sign in at https://front.test/login.');
	});

	test('registration fails alike for a taken and a free address when no link can be made', async () => {
		const { register } = createAccountServices(
			options,
			{ ...browserConfig, links: { signIn: 'https://{workspace}.front.test/login' } },
			directory,
		).workflows;

		const { email: taken } = await createUser();

		const free = `register-${++sequence}@example.test`;

		for (const email of [taken, free]) {
			await expect(
				run((ports) => {
					const { established } = ports;

					const workspace = { ...established.workspace, slug: 'No_Slug' };

					return register({ ...ports, established: { ...established, workspace } }, request(), {
						name: 'N',
						email,
						password,
					});
				}),
			).rejects.toThrow('cannot stand in a link');
		}
	});

	test('registration stays neutral and sends the verification link after commit', async () => {
		expect(
			await run((ports) =>
				sessionServices.workflows.register(ports, request(), {
					name: 'N',
					email: 'x@example.test',
					password,
				}),
			),
		).toEqual({ status: 'disabled' });

		const existing = await createUser();

		mails.length = 0;
		expect(
			await run((ports) =>
				flows.register(
					ports,
					request(),
					{ name: 'Again', email: existing.email, password },
					{ verificationLink: '/v' },
				),
			),
		).toEqual({ status: 'accepted' });
		await Promise.all(dispatched.splice(0));
		// The owner is told, with nothing that acts on the account.
		expect(mails.map(({ to, subject }) => ({ to, subject }))).toEqual([
			{ to: existing.email, subject: 'You already have an account' },
		]);
		expect(mails[0]?.body).toContain('sign in at http://app.test');
		expect(mails[0]?.body).not.toContain('token=');
		mails.length = 0;

		const email = `register-${++sequence}@example.test`;

		const newPassword = ' e\u0301📦📦📦📦 ';

		// A taken address is refused the same input as a free one.
		for (const address of [existing.email, email]) {
			await expect(
				run((ports) =>
					flows.register(ports, request(), {
						name: 'New',
						email: address,
						password: '📦'.repeat(4),
					}),
				),
			).rejects.toBeInstanceOf(ValidationError);
		}

		// The rules of a workspace are not guessed when the request names none.
		await expect(
			run((ports) =>
				flows.register({ ...ports, established: { workspace: { id: 0 } } as never }, request(), {
					name: 'New',
					email,
					password: newPassword,
				}),
			),
		).rejects.toThrow('Established workspace identity is required.');

		expect(
			await run((ports) =>
				flows.register(
					ports,
					request(),
					{ name: 'New', email, password: newPassword },
					{ verificationLink: '/email/verify' },
				),
			),
		).toEqual({ status: 'accepted' });
		await Promise.all(dispatched.splice(0));
		expect(mails.map(({ to, subject }) => ({ to, subject }))).toEqual([
			{ to: email, subject: 'Verify your email' },
		]);
		const [row] = await admin.unsafe<{ id: number; password: string }[]>(
			'SELECT id, password FROM users WHERE email_lookup=$1',
			[lookup(email)],
		);

		expect(await verifyPassword(newPassword, String(row?.password))).toBe(true);

		const link = request(new URL(lastLink()).pathname + new URL(lastLink()).search);

		const verify = (presented: Request, signedInAs = String(row?.id)) =>
			run((ports) => {
				const user = { id: Number(signedInAs), isActive: true, authVersion: 0 };

				const auth = { credentialSource: 'session' as const, user };

				return flows.verifyEmail(
					{ ...ports, established: { ...ports.established, auth } },
					presented,
				);
			});

		expect(await verify(link)).toEqual({ status: 'verified' });
		// The second click finds the address proven.
		expect(await verify(link)).toEqual({ status: 'verified' });
		expect(await verify(request('/email/verify'))).toEqual({ status: 'other-account' });
		expect(await verify(request(`/email/verify?id=${row?.id}`))).toEqual({ status: 'invalid' });

		// A uniqueness failure is neutral only when the account reads back afterwards.
		const unreadable = createAccountServices(options, browserConfig, {
			...directory,
			bindAccounts: (...args: Parameters<typeof directory.bindAccounts>) => {
				const store = directory.bindAccounts(...args);

				return Object.freeze({
					...store,
					directory: (ports: Parameters<typeof store.directory>[0]) => ({
						...store.directory(ports),
						findByEmail: async () => null,
					}),
				});
			},
		}).workflows;

		await expect(
			run((ports) =>
				unreadable.register(ports, request(), { name: 'Race', email: existing.email, password }),
			),
		).rejects.toMatchObject({ code: 'DATABASE_UNIQUE_CONSTRAINT' });

		mails.length = 0;

		const silent = `register-${++sequence}@example.test`;

		await run((ports) =>
			flows.register(ports, request(), { name: 'Quiet', email: silent, password }),
		);
		await Promise.all(dispatched.splice(0));
		expect(mails).toHaveLength(0);
	});

	test('password reset requests are neutral and a signed link sets one password', async () => {
		const target = await createUser();

		const inactive = await createUser({ is_active: false });

		await admin.unsafe(
			"INSERT INTO auth_passkeys (id, user_id, name, public_key, counter, device_type, backed_up) VALUES ('pk-reset', $1, 'Phone', 'key', 0, 'singleDevice', false)",
			[target.id],
		);
		admission.refuse = true;
		expect(
			(
				await run((ports) =>
					flows.requestPasswordReset(ports, request(), target.email, { link: '/r' }),
				)
			).status,
		).toBe('refused');
		expect(
			(
				await run((ports) =>
					flows.resetPassword(ports, request(), { email: target.email, password: 'long-enough' }),
				)
			).status,
		).toBe('refused');
		admission.refuse = false;
		mails.length = 0;
		for (const email of ['nobody@example.test', inactive.email, target.email]) {
			expect(
				await run((ports) =>
					flows.requestPasswordReset(ports, request(), email, { link: '/reset-password' }),
				),
			).toEqual({ status: 'accepted' });
		}

		await Promise.all(dispatched.splice(0));
		expect(mails.map(({ to }) => to)).toEqual([target.email]);
		const link = new URL(lastLink());

		const signed = request(link.pathname + link.search);

		for (const input of [
			{ email: null, password: 'Replacement!Password123' },
			{ email: target.email, password: 'short' },
			{ email: target.email, password: 42 },
			{ email: target.email, password: '📦'.repeat(4) },
			{ email: target.email, password: `${'📦'.repeat(64)}a` },
			{ email: target.email, password: ' \t '.repeat(3) },
		]) {
			expect(await run((ports) => flows.resetPassword(ports, signed, input))).toEqual(
				input.email === null
					? { status: 'invalid' }
					: { status: 'invalid-password', message: expect.any(String) },
			);
		}

		const before = await userRow(target.id);

		const newPassword = ' e\u0301📦📦📦📦 ';

		expect(
			await run((ports) =>
				flows.resetPassword(ports, signed, {
					email: target.email,
					password: newPassword,
				}),
			),
		).toEqual({ status: 'reset' });
		const after = await userRow(target.id);

		expect(Number(after.auth_version)).toBe(Number(before.auth_version) + 1);
		expect(await verifyPassword(newPassword, String(after.password))).toBe(true);
		expect(await verifyPassword(newPassword.normalize('NFC'), String(after.password))).toBe(false);
		expect(
			await admin.unsafe('SELECT id FROM auth_passkeys WHERE user_id=$1', [target.id]),
		).toHaveLength(0);
		expect(
			await run((ports) =>
				flows.resetPassword(ports, signed, {
					email: target.email,
					password: 'Replacement!Password123',
				}),
			),
		).toEqual({ status: 'invalid' });
		expect(
			await run((ports) =>
				flows.resetPassword(ports, request(`/reset-password?token=forged&email=${target.email}`), {
					email: target.email,
					password: 'Replacement!Password123',
				}),
			),
		).toEqual({ status: 'invalid' });
	});

	test('existing short and long passwords remain valid for exact sign-in and account proofs', async () => {
		for (const exactPassword of [' 📦 ', ` ${'📦'.repeat(510)} `]) {
			const { id, email } = await createUser({ password: exactPassword });

			const payload = { email, password: exactPassword };

			const principal = { id, authVersion: 0 };

			const signin = await run((ports) =>
				flows.signIn(ports, request(), parseLoginCredentials(payload)),
			);

			if (signin.status !== 'signed-in') {
				throw new Error('Expected the existing password to start a session.');
			}

			const confirmRequest = request('/', { headers: { cookie: cookieOf(signin.setCookie) } });

			expect(
				await run((ports) => flows.issueToken(ports, request(), parseTokenCredentials(payload))),
			).toMatchObject({ status: 'issued' });
			expect(
				await run((ports) =>
					flows.confirmPassword(ports, confirmRequest, principal, exactPassword),
				),
			).toMatchObject({ status: 'confirmed' });
			expect(
				await run((ports) =>
					flows.manageCredentials(ports, request(), principal, { password: exactPassword }),
				),
			).toMatchObject({ status: 'managed' });
			expect(
				await run((ports) =>
					flows.signIn(ports, request(), { email, password: exactPassword.trim() }),
				),
			).toEqual({ status: 'denied', error: 'invalid_credentials' });
		}
	});

	test('resend failure preserves the committed proof and reports only safe delivery codes', async () => {
		const user = await createUser({ email_verified_at: null });

		const principal = { id: user.id, authVersion: 0 };

		const sender = createAccountServices(
			{
				...options,
				mail: {
					async send(message) {
						throw Object.assign(new Error(`${message.to} ${message.body}`), {
							code: 'SMTP_CONNECTION_FAILED',
							cause: { code: 'ECONNREFUSED' },
						});
					},
				},
			},
			browserConfig,
			directory,
		).workflows;

		const failure = await run((ports) =>
			sender.sendVerification(ports, request(), principal, { link: '/v' }),
		).catch((error: unknown) => error);

		expect(failure).toMatchObject({
			code: 'DATABASE_POST_COMMIT_FAILED',
			data: 'committed',
			failedObservers: [
				{
					cause: {
						message: 'Mail delivery is unavailable. Try again later.',
						codes: ['SMTP_CONNECTION_FAILED', 'ECONNREFUSED'],
					},
				},
			],
		});
		expect(JSON.stringify(failure)).not.toContain(user.email);
		expect(
			await admin.unsafe(
				"SELECT id FROM auth_one_time_tokens WHERE user_id=$1 AND purpose='email_verify'",
				[user.id],
			),
		).toHaveLength(1);
		expect(
			await run((ports) => flows.sendVerification(ports, request(), principal, { link: '/v' })),
		).toEqual({ status: 'accepted' });
	});

	test('verification resend and MFA enrollment act for the signed-in account only', async () => {
		const unverified = await createUser({ email_verified_at: null });

		const principal = { id: unverified.id, authVersion: 0 };

		admission.refuse = true;
		expect(
			(await run((ports) => flows.sendVerification(ports, request(), principal, { link: '/v' })))
				.status,
		).toBe('refused');
		admission.refuse = false;
		mails.length = 0;
		expect(
			await run((ports) => flows.sendVerification(ports, request(), principal, { link: '/v' })),
		).toEqual({ status: 'accepted' });
		expect(mails).toHaveLength(1);

		const proposal = await run((ports) => flows.beginMfaEnrollment(ports, principal, request()));

		expect(proposal.otpauth).toContain(encodeURIComponent(unverified.email));
		// A browser page keeps its proposal across reloads; the cookie never carries the secret.
		const browse = (cookie?: string, account = principal) =>
			run((ports) =>
				flows.beginMfaEnrollment(
					ports,
					account,
					request('/account/mfa', cookie ? { headers: { cookie } } : undefined),
				),
			);

		const first = await browse();

		const proposalHeader = 'setCookie' in first ? String(first.setCookie) : '';

		const proposalCookie = cookieOf(proposalHeader);

		expect(proposalHeader).toContain('HttpOnly; SameSite=Lax; Max-Age=600');
		expect(proposalHeader).not.toContain(first.secret);
		expect((await browse(proposalCookie)).secret).toBe(first.secret);
		expect((await browse()).secret).not.toBe(first.secret);

		// The secret comes from a key derived for this purpose, not from the signing secret itself.
		const [name, value = ''] = proposalCookie.split('=');

		const [expiresAt, nonce, signature] = value.split('.');

		const rawKeyed = createHmac('sha256', secret)
			.update(`mfa-secret:${unverified.id}.0.${expiresAt}.${nonce}`)
			.digest()
			.subarray(0, 20);

		expect(value).toBe(first.setupToken);
		expect(first.secret).not.toBe(encodeBase32(rawKeyed));

		for (const altered of [`${Number(expiresAt) + 60_000}.${nonce}.${signature}`, 'garbage']) {
			expect((await browse(`${name}=${altered}`)).secret).not.toBe(first.secret);
		}

		const other = await createUser();

		expect((await browse(proposalCookie, { id: other.id, authVersion: 0 })).secret).not.toBe(
			first.secret,
		);

		try {
			setSystemTime(new Date(Number(expiresAt) + 1));
			expect((await browse(proposalCookie)).secret).not.toBe(first.secret);
			// Nor one that would outlive a setup issued now.
			setSystemTime(new Date(Number(expiresAt) - 600_001));
			expect((await browse(proposalCookie)).secret).not.toBe(first.secret);
		} finally {
			setSystemTime();
		}

		expect(flows.discardMfaProposal()).toContain(
			`${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
		);

		const signed = await run((ports) =>
			flows.signIn(ports, request(), { email: unverified.email, password }),
		);

		if (signed.status !== 'signed-in') {
			throw new Error('Expected browser session');
		}

		const sessionCookie = cookieOf(signed.setCookie);

		const confirmed = await run((ports) =>
			flows.confirmPassword(
				ports,
				request('/', { headers: { cookie: sessionCookie } }),
				principal,
				password,
			),
		);

		if (confirmed.status !== 'confirmed') {
			throw new Error('Expected password confirmation');
		}

		const enrollmentRequest = () =>
			request('/', {
				headers: { cookie: `${sessionCookie}; ${cookieOf(confirmed.setCookie)}` },
			});

		const enroll = (input: { setupToken?: string; code: string }, account = principal) =>
			run((ports) =>
				flows.enrollMfa(ports, enrollmentRequest(), account, {
					setupToken: proposal.setupToken,
					...input,
				}),
			);

		admission.refuse = true;
		expect((await enroll({ code: '1' })).status).toBe('refused');
		admission.refuse = false;

		// Only an unexpired token this server issued for this account and epoch names a setup.
		const otherSetup = await run((ports) =>
			flows.beginMfaEnrollment(ports, { id: other.id, authVersion: 0 }, request()),
		);

		const forged = `${proposal.setupToken.slice(0, -1)}${proposal.setupToken.endsWith('A') ? 'B' : 'A'}`;

		for (const setupToken of [' ', forged, otherSetup.setupToken]) {
			expect(await enroll({ setupToken, code: '123456' })).toEqual({ status: 'invalid-setup' });
		}

		try {
			setSystemTime(new Date(Number(proposal.setupToken.split('.')[0]) + 1));
			expect(await enroll({ code: generateTotp(proposal.secret) })).toEqual({
				status: 'invalid-setup',
			});
		} finally {
			setSystemTime();
		}

		expect(await enroll({ code: 'abcdef' })).toEqual({ status: 'invalid-code' });

		// Without the session guard the proof travels in a header, bound to the credential.
		const tokenPrincipal = { ...principal, tokenId: 1 };

		const issued = await runWithAuthContext({ ...tokenPrincipal, isActive: true }, 'bearer', () =>
			run((ports) =>
				tokenServices.workflows.confirmPassword(
					ports,
					request('/', { headers: { authorization: 'Bearer fixture' } }),
					tokenPrincipal,
					password,
				),
			),
		);

		if (issued.status !== 'issued') {
			throw new Error('Expected a header confirmation');
		}

		const confirmedToken = () =>
			request('/', {
				headers: {
					authorization: 'Bearer fixture',
					'x-password-confirmation': issued.confirmation,
				},
			});

		const tokenEnroll = (tokenId: number, input: Request) =>
			runWithAuthContext({ ...principal, tokenId, isActive: true }, 'bearer', () =>
				run((ports) =>
					tokenServices.workflows.enrollMfa(
						ports,
						input,
						{ ...principal, tokenId },
						{ setupToken: proposal.setupToken, code: generateTotp(proposal.secret) },
					),
				),
			);

		for (const [tokenId, input] of [
			[1, request()],
			[2, confirmedToken()],
		] as const) {
			expect(await tokenEnroll(tokenId, input)).toEqual({ status: 'unconfirmed' });
		}

		await expect(
			enroll({ code: generateTotp(proposal.secret) }, { ...principal, authVersion: 5 }),
		).rejects.toThrow('Account changed');

		// A concurrent change between the read and the guarded write is a conflict too.
		await admin.unsafe(
			'CREATE FUNCTION skip_mfa_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$',
		);
		await admin.unsafe(
			`CREATE TRIGGER skip_mfa_write BEFORE UPDATE OF mfa_secret ON users FOR EACH ROW WHEN (OLD.id=${unverified.id}) EXECUTE FUNCTION skip_mfa_write()`,
		);
		try {
			await expect(enroll({ code: generateTotp(proposal.secret) })).rejects.toThrow(
				'Account changed',
			);
		} finally {
			await admin.unsafe('DROP TRIGGER skip_mfa_write ON users');
			await admin.unsafe('DROP FUNCTION skip_mfa_write()');
		}

		const bearer = await tokenEnroll(1, confirmedToken());

		if (bearer.status !== 'enrolled') {
			throw new Error('Expected enrollment');
		}

		expect(bearer.token).toStartWith('strp_');
		expect(bearer.recoveryCodes).toHaveLength(generateRecoveryCodes().length);
		const row = await userRow(unverified.id);

		expect(row.mfa_enabled).toBe(true);
		expect(row.mfa_recovery_codes).toContain(
			hashRecoveryCode(bearer.recoveryCodes[0] ?? '', secret),
		);
		expect(Number(row.auth_version)).toBe(1);
	});

	test('every action of a signed-in account refuses a changed or inactive one alike', async () => {
		const stale = await createUser({ mfa: generateTotpSecret() });

		const inactive = await createUser({ is_active: false });

		for (const [account, authVersion] of [
			[stale, 9],
			[inactive, 0],
		] as const) {
			const user = { id: account.id, authVersion };

			const before = await userRow(account.id);

			const actions: Record<string, (ports: AccountRequestPorts) => Promise<unknown>> = {
				changeName: (ports) => flows.changeName(ports, user, { name: 'Changed' }),
				changePassword: (ports) =>
					flows.changePassword(ports, request(), user, {
						currentPassword: password,
						newPassword: 'Another!Password123',
					}),
				changeEmail: (ports) =>
					flows.changeEmail(ports, request(), user, {
						currentPassword: password,
						newEmail: 'moved@example.test',
					}),
				confirmPassword: (ports) => flows.confirmPassword(ports, request(), user, password),
				manageCredentials: (ports) => flows.manageCredentials(ports, request(), user, { password }),
				beginMfaEnrollment: (ports) => flows.beginMfaEnrollment(ports, user, request()),
				enrollMfa: (ports) =>
					flows.enrollMfa(ports, request(), user, { setupToken: 'token', code: '000000' }),
				manageMfa: (ports) =>
					flows.manageMfa(ports, request(), user, { action: 'disable', code: '000000' }),
				sendVerification: (ports) =>
					flows.sendVerification(ports, request(), user, { link: '/email/verify' }),
				invitationState: (ports) => flows.workspaceInvitationState(ports, user),
				acceptInvitation: (ports) => flows.acceptWorkspaceInvitation(ports, request(), user),
			};

			for (const [name, action] of Object.entries(actions)) {
				await expect(run(action), name).rejects.toThrow('Account changed. Sign in again.');
			}

			expect(await userRow(account.id)).toEqual(before);
		}
	});

	test('only an accepted proof gives its attempt back', async () => {
		/** The status of one call, and how many attempts it gave back. */
		const counted = async <T extends { readonly status: string }>(
			work: (ports: AccountRequestPorts) => Promise<T>,
		) => {
			const before = admission.refunds;

			const result = await run(work);

			return { result, outcome: [result.status, admission.refunds - before] };
		};

		const account = await createUser();

		const signed = await run((ports) =>
			flows.signIn(ports, request(), { email: account.email, password }),
		);

		const session = signed.status === 'signed-in' ? cookieOf(signed.setCookie) : '';

		const browser = (...cookies: string[]) =>
			request('/', { headers: { cookie: cookies.join('; ') } });

		const principal = { id: account.id, authVersion: 0 };

		const confirm = (from: string, user: typeof principal, proof: string) =>
			counted((ports) => flows.confirmPassword(ports, browser(from), user, proof));

		expect((await confirm(session, principal, 'wrong')).outcome).toEqual(['incorrect', 0]);

		const confirmed = await confirm(session, principal, password);

		expect(confirmed.outcome).toEqual(['confirmed', 1]);

		for (const [proof, outcome] of [
			['wrong', ['incorrect', 0]],
			[password, ['managed', 1]],
		] as const) {
			const managed = await counted((ports) =>
				flows.manageCredentials(ports, browser(session), principal, { password: proof }),
			);

			expect(managed.outcome).toEqual([...outcome]);
		}

		const fresh = (from: string, result: (typeof confirmed)['result']) =>
			browser(from, result.status === 'confirmed' ? cookieOf(result.setCookie) : '');

		const proposal = await run((ports) => flows.beginMfaEnrollment(ports, principal, request()));

		const enroll = (code: string) =>
			counted((ports) =>
				flows.enrollMfa(ports, fresh(session, confirmed.result), principal, {
					setupToken: proposal.setupToken,
					code,
				}),
			);

		expect((await enroll('abcdef')).outcome).toEqual(['invalid-code', 0]);

		const enrolled = await enroll(generateTotp(proposal.secret));

		expect(enrolled.outcome).toEqual(['enrolled', 1]);

		if (enrolled.result.status !== 'enrolled') {
			throw new Error('Expected enrollment');
		}

		const replaced = cookieOf(enrolled.result.setCookie ?? '');

		const next = { ...principal, authVersion: 1 };

		const again = await confirm(replaced, next, password);

		for (const [code, outcome] of [
			['000000', ['invalid-code', 0]],
			[enrolled.result.recoveryCodes[0] ?? '', ['changed', 1]],
		] as const) {
			const managed = await counted((ports) =>
				flows.manageMfa(ports, fresh(replaced, again.result), next, {
					action: 'regenerate',
					code,
				}),
			);

			expect(managed.outcome).toEqual([...outcome]);
		}

		const factor = generateTotpSecret();

		const challenged = await createUser({ mfa: factor });

		const challenge = await run((ports) =>
			flows.signInBrowser(ports, request(), { email: challenged.email, password }),
		);

		const pending =
			challenge.status === 'challenge'
				? cookieOf(challenge.response.headers.get('set-cookie') ?? '')
				: '';

		for (const [code, outcome] of [
			['000000', ['invalid-code', 0]],
			[generateTotp(factor), ['signed-in', 1]],
		] as const) {
			const completed = await counted((ports) =>
				flows.completeMfaChallenge(ports, browser(pending), code),
			);

			expect(completed.outcome).toEqual([...outcome]);
		}
	});

	test('password confirmation and credential management prove the current password', async () => {
		const account = await createUser();

		const principal = { id: account.id, authVersion: 0 };

		admission.refuse = true;
		expect(
			(await run((ports) => flows.confirmPassword(ports, request(), principal, password))).status,
		).toBe('refused');
		expect(
			(await run((ports) => flows.manageCredentials(ports, request(), principal, { password })))
				.status,
		).toBe('refused');
		admission.refuse = false;
		expect(
			await run((ports) => flows.confirmPassword(ports, request(), principal, 'wrong')),
		).toEqual({ status: 'incorrect' });

		// The confirmation cookie binds to the browser session that presented the request.
		const browser = await run((ports) =>
			flows.signIn(ports, request(), { email: account.email, password }),
		);

		const sessionCookie = browser.status === 'signed-in' ? cookieOf(browser.setCookie) : '';

		const confirmed = await run((ports) =>
			flows.confirmPassword(
				ports,
				request('/', { headers: { cookie: sessionCookie } }),
				principal,
				password,
			),
		);

		expect(confirmed.status === 'confirmed' && confirmed.setCookie).toContain('=');

		const login = await run((ports) =>
			flows.signIn(ports, request(), { email: account.email, password }),
		);

		const issue = (tokenName: string) =>
			run((ports) =>
				flows.issueToken(ports, request(), {
					email: account.email,
					password,
					tokenName,
					abilities: [],
				}),
			);

		expect(login.status).toBe('signed-in');
		expect((await issue('cli')).status).toBe('issued');
		expect((await issue('deploy')).status).toBe('issued');
		expect(
			await run((ports) =>
				flows.manageCredentials(ports, request(), principal, { password: 'wrong' }),
			),
		).toEqual({ status: 'incorrect' });

		// Without a password and without a fresh confirmation there is nothing to check.
		expect(await run((ports) => flows.manageCredentials(ports, request(), principal, {}))).toEqual({
			status: 'unconfirmed',
		});

		const listed = await run((ports) =>
			flows.manageCredentials(ports, request(), principal, { password }),
		);

		if (listed.status !== 'managed') {
			throw new Error('Expected credentials');
		}

		expect(listed.devices?.[0]?.device).toStartWith('device:');
		expect(listed.tokens?.[0]?.token).toStartWith('token:');
		const device = String(listed.devices?.[0]?.device).slice('device:'.length);

		const cli = listed.tokens?.find(({ name }) => name === 'cli');

		const tokenId = Number(String(cli?.token).slice('token:'.length));

		const revoked = await run((ports) =>
			flows.manageCredentials(ports, request(), principal, { password, device, tokenId }),
		);

		// The one named token is removed.
		expect(revoked).toMatchObject({ status: 'managed', tokens: [{ name: 'deploy' }] });
		expect(revoked.status === 'managed' && revoked.devices).toHaveLength(
			(listed.devices?.length ?? 0) - 1,
		);

		// Without the session guard only tokens are listed; without tokens only devices.
		expect(
			await run((ports) =>
				tokenServices.workflows.manageCredentials(ports, request(), principal, { password }),
			),
		).toMatchObject({ status: 'managed', devices: undefined, tokens: [{ name: 'deploy' }] });
		expect(
			await run((ports) =>
				sessionServices.workflows.manageCredentials(ports, request(), principal, { password }),
			),
		).toMatchObject({ status: 'managed', devices: expect.any(Array) });
	});

	test('credential building blocks refuse what their composition did not select', async () => {
		const account = await createUser();

		const record = await run((ports) =>
			services.accounts.directory(ports).findByIdOrThrow(account.id),
		);

		await expect(
			run((ports) =>
				sessionServices.workflows.createApiToken(ports, record, { name: 'x', abilities: [] }),
			),
		).rejects.toThrow('API tokens require the token guard');
		await expect(
			run((ports) => tokenServices.workflows.startSession(ports, request(), record)),
		).rejects.toThrow('Session workflows require the session guard.');
		await expect(
			run((ports) => tokenServices.workflows.hasPendingMfa(ports, request())),
		).rejects.toThrow('The MFA challenge requires MFA and the session guard.');
		expect(await run((ports) => tokenServices.workflows.tokenGrants(ports, record))).toEqual([
			'read',
		]);
		expect(flows.checkSecondFactor(record, undefined)).toMatchObject({ ok: true });
		await run((ports) => flows.persistSecondFactor(ports, record, {}));
		await run(async (ports) => flows.recordSuccess(ports, 'login', 'passkey'));
		expect(events.at(-1)).toMatchObject({ event: 'auth.login', outcome: 'success' });
		expect(Object.isFrozen(flows)).toBe(true);
	});

	test('password logins admit the credential before any account lookup', async () => {
		const member = await createUser();

		const order: string[] = [];

		const admit = options.credentialAdmission;

		if (!admit) {
			throw new Error('The fixture options admit credentials');
		}

		const observed = createAccountServices(
			{
				...options,
				credentialAdmission: async (request, account, reservation) => {
					order.push(`admission:${account}`);

					return admit(request, account, reservation);
				},
			},
			browserConfig,
			{
				...directory,
				bindAccounts: (...args: Parameters<typeof directory.bindAccounts>) => {
					const store = directory.bindAccounts(...args);

					return Object.freeze({
						...store,
						directory: (ports: Parameters<typeof store.directory>[0]) => {
							const accounts = store.directory(ports);

							return {
								...accounts,
								findByEmail: async (address: string) => {
									order.push('lookup');

									return accounts.findByEmail(address);
								},
							};
						},
					});
				},
			},
		).workflows;

		const credentials = { email: member.email, password };

		const logins: ((ports: AccountRequestPorts) => Promise<{ readonly status: string }>)[] = [
			(ports: AccountRequestPorts) => observed.signIn(ports, request(), credentials),
			(ports: AccountRequestPorts) =>
				observed.issueToken(ports, request(), { ...credentials, tokenName: 'api', abilities: [] }),
			(ports: AccountRequestPorts) => observed.signInBrowser(ports, request(), credentials),
		];

		expect(
			await run((ports) => observed.signIn(ports, request(), { ...credentials, password: '' })),
		).toEqual({ status: 'denied', error: 'invalid_credentials' });
		expect(order).toEqual([`admission:${member.email}`]);

		for (const login of logins) {
			order.length = 0;
			admission.refuse = true;
			expect((await run(login)).status).toBe('refused');
			admission.refuse = false;
			expect(order).toEqual([`admission:${member.email}`]);

			order.length = 0;
			await run(login);
			expect(order.slice(0, 2)).toEqual([`admission:${member.email}`, 'lookup']);
		}
	});

	describe('account paths deny malformed persisted state as inactive', () => {
		// Each schema change breaks one column for the accounts made under it; the last statement
		// restores the schema the other tests use.
		const states = [
			{
				name: 'missing status',
				breakSchema: ['ALTER TABLE users ALTER COLUMN is_active DROP NOT NULL'],
				value: 'UPDATE users SET is_active = NULL WHERE id = $1',
				restore: [
					'UPDATE users SET is_active = TRUE WHERE is_active IS NULL',
					'ALTER TABLE users ALTER COLUMN is_active SET NOT NULL',
				],
			},
			{
				name: 'missing epoch',
				breakSchema: ['ALTER TABLE users ALTER COLUMN auth_version DROP NOT NULL'],
				value: 'UPDATE users SET auth_version = NULL WHERE id = $1',
				restore: [
					'UPDATE users SET auth_version = 0 WHERE auth_version IS NULL',
					'ALTER TABLE users ALTER COLUMN auth_version SET NOT NULL',
				],
			},
			{
				// The driver returns smallint as a number: a status of another type.
				name: 'numeric status',
				breakSchema: [
					'ALTER TABLE users ALTER COLUMN is_active DROP DEFAULT',
					'ALTER TABLE users ALTER COLUMN is_active TYPE smallint USING is_active::int',
				],
				value: 'UPDATE users SET is_active = 1 WHERE id = $1',
				restore: [
					'ALTER TABLE users ALTER COLUMN is_active TYPE boolean USING is_active <> 0',
					'ALTER TABLE users ALTER COLUMN is_active SET DEFAULT TRUE',
				],
			},
			{
				// The driver returns numeric as a string: an epoch of another type.
				name: 'string epoch',
				breakSchema: ['ALTER TABLE users ALTER COLUMN auth_version TYPE numeric'],
				value: 'UPDATE users SET auth_version = 0 WHERE id = $1',
				restore: ['ALTER TABLE users ALTER COLUMN auth_version TYPE integer'],
			},
		];

		for (const state of states) {
			test(state.name, async () => {
				const account = await createUser();

				// Credentials issued while the account was valid: a bearer token and a browser session.
				const issued = await run((ports) =>
					flows.issueToken(ports, request(), {
						email: account.email,
						password,
						tokenName: 'state',
						abilities: [],
					}),
				);

				const signed = await run((ports) =>
					flows.signInBrowser(ports, request(), { email: account.email, password }),
				);

				if (issued.status !== 'issued' || signed.status !== 'signed-in') {
					throw new Error(`Expected credentials before breaking ${state.name}`);
				}

				const session = signed.response.headers
					.getSetCookie()
					.map(cookieOf)
					.find((cookie) => !cookie.endsWith('='));

				const authenticate = (headers: Record<string, string>, invoker = invoke) =>
					invoker(
						{ kind: 'command', actor: { kind: 'system', policy: 'fixture.account-state' } },
						async (ports: ExecutionPersistence) =>
							(await services.metadata(ports).authenticate(request('/', { headers }))).status,
					);

				expect(await authenticate({ authorization: `Bearer ${issued.token}` })).toBe(
					'authenticated',
				);
				expect(await authenticate({ cookie: session ?? '' })).toBe('authenticated');

				let fresh: Awaited<ReturnType<typeof createNativePersistenceApplication>> | undefined;

				try {
					for (const statement of state.breakSchema) {
						await admin.unsafe(statement);
					}

					// A changed column type invalidates the statements the running pool prepared, so the
					// paths run on a fresh pool, closed before the schema is restored.
					fresh = await accountApplication(operations.url);
					const current = createPersistenceInvocation(fresh.application);

					const within = <T>(work: (ports: AccountRequestPorts) => Promise<T>) =>
						current(
							{ kind: 'command', actor: { kind: 'system', policy: 'fixture.account-state' } },
							(ports: ExecutionPersistence) => work({ ...ports, established: established() }),
						);

					// Without triggers: a trigger function cached under the original column types would
					// refuse the changed row before any account path could read it.
					await admin.begin(async (transaction) => {
						await transaction.unsafe('SET LOCAL session_replication_role = replica');
						await transaction.unsafe(state.value, [account.id]);
					});

					// Token auth and session refresh.
					expect(await authenticate({ authorization: `Bearer ${issued.token}` }, current)).not.toBe(
						'authenticated',
					);
					expect(await authenticate({ cookie: session ?? '' }, current)).not.toBe('authenticated');
					// Password sign-in, JSON, token and browser: the typed denial of an inactive account.
					expect(
						await within((ports) =>
							flows.signIn(ports, request(), { email: account.email, password }),
						),
					).toEqual({ status: 'denied', error: 'account_inactive' });
					expect(
						await within((ports) =>
							flows.issueToken(ports, request(), {
								email: account.email,
								password,
								tokenName: 'state',
								abilities: [],
							}),
						),
					).toEqual({ status: 'denied', error: 'account_inactive' });
					expect(
						await within((ports) =>
							flows.signInBrowser(ports, request(), { email: account.email, password }),
						),
					).toEqual({ status: 'denied' });
					// SSO.
					expect(
						await within((ports) =>
							flows.completeSsoLogin(
								ports,
								request(),
								{ email: account.email, name: 'S' },
								'github',
							),
						),
					).toEqual({ status: 'denied' });
					// Password reset: the request stays neutral and no link is sent.
					mails.length = 0;
					dispatched.length = 0;
					expect(
						(
							await within((ports) =>
								flows.requestPasswordReset(ports, request(), account.email, { link: '/r' }),
							)
						).status,
					).not.toBe('refused');
					// The fixture dispatches on the original pool, where a changed column type can fail as a
					// database error; either way no link is written.
					await Promise.allSettled(dispatched);
					expect(mails).toHaveLength(0);
					// Passkeys and other credential flows read the account through withAccount: they see
					// an inactive record whose epoch matches no credential.
					const seen = await within((ports) =>
						flows.withAccount(ports, account.id, async (record) => record),
					);

					expect(seen?.is_active).toBe(false);
					expect(seen?.auth_version).toBe(state.name.endsWith('epoch') ? -1 : 0);
				} finally {
					await fresh?.close();
					for (const statement of state.restore) {
						await admin.unsafe(statement);
					}
				}
			});
		}
	});

	test('SESSION_TTL_SECONDS sets the session length', async () => {
		const short = createAccountServices(
			{ ...options, environment: { ...options.environment, SESSION_TTL_SECONDS: '60' } },
			browserConfig,
			directory,
		);

		const { email } = await createUser();

		const signed = await run((ports) =>
			short.workflows.signIn(ports, request(), { email, password }),
		);

		if (signed.status !== 'signed-in') {
			throw new Error('Expected a session');
		}

		expect(signed.setCookie).toContain('Max-Age=60');
	});

	test('workspace SSO policy admits only the selected enterprise session, including after MFA', async () => {
		let discoveryAvailable = false;

		const idp = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch(_request, server): Response {
				if (!discoveryAvailable) {
					return new Response(null, { status: 503 });
				}

				const { url } = server;

				return Response.json({
					issuer: url.origin,
					authorization_endpoint: new URL('/authorize', url).href,
					token_endpoint: new URL('/token', url).href,
					jwks_uri: new URL('/keys', url).href,
					end_session_endpoint: new URL('/logout', url).href,
				});
			},
		});

		try {
			const environment = {
				...options.environment,
				// The map configures workspace 1 here, so the flat connection is unset.
				OIDC_ISSUER: '',
				OIDC_CLIENT_ID: '',
				OIDC_CLIENT_SECRET: '',
				ENTERPRISE_SSO_WORKSPACES: JSON.stringify({
					1: {
						required: true,
						sessionMaxAgeSeconds: 240,
						oidc: {
							OIDC_ISSUER: idp.url.origin,
							OIDC_CLIENT_ID: 'workspace-one',
							OIDC_CLIENT_SECRET: secret,
							OIDC_REDIRECT_URI: 'https://app.test/auth/oidc/callback',
							OIDC_RP_INITIATED_LOGOUT: 'true',
						},
					},
					2: {
						oidc: {
							OIDC_ISSUER: idp.url.origin,
							OIDC_CLIENT_ID: 'workspace-two',
							OIDC_CLIENT_SECRET: secret,
							OIDC_REDIRECT_URI: 'https://second.app.test/auth/oidc/callback',
						},
					},
				}),
			};

			const protectedServices = createAccountServices(
				{ ...options, environment },
				browserConfig,
				directory,
			);

			const secured = protectedServices.workflows;

			const first = new Request('https://app.test');

			const second = new Request('https://second.app.test');

			const factor = generateTotpSecret();

			const user = await createUser({ mfa: factor });

			const credentials = { email: user.email, password };

			const [recovery = ''] = generateRecoveryCodes();

			await admin.unsafe('UPDATE users SET mfa_recovery_codes=$1 WHERE id=$2', [
				JSON.stringify([hashRecoveryCode(recovery, secret)]),
				user.id,
			]);
			const local = await run((ports) =>
				flows.signIn(ports, first, { ...credentials, mfa_code: recovery }),
			);

			const persistence = createHttpPersistence(invoke, {
				metadata: protectedServices.metadata,
				workspaces: true,
				production: false,
				allowWorkspaceDevHeaders: false,
				workspaceSelection: { resolveWorkspaceId: async (host) => (host === 'app.test' ? 1 : 2) },
			});

			const currentUser = (request: Request) =>
				persistence(
					request,
					openingRoute((_request, ports) => Response.json(ports.established.auth.user?.id ?? null)),
					memberRoute,
				);

			if (local.status !== 'signed-in') {
				throw new Error('Expected the pre-policy password session to be issued.');
			}

			expect(
				await (
					await currentUser(new Request(first, { headers: { cookie: cookieOf(local.setCookie) } }))
				).json(),
			).toBeNull();
			expect(await run((ports) => secured.signIn(ports, first, credentials))).toMatchObject({
				status: 'refused',
				response: { status: 403 },
			});
			expect(
				await run((ports) =>
					secured.issueToken(ports, first, { ...credentials, tokenName: 'local', abilities: [] }),
				),
			).toMatchObject({ status: 'refused' });
			expect(
				await run((ports) =>
					secured.completeSsoLogin(ports, first, { email: user.email, name: 'Local' }, 'github'),
				),
			).toEqual({ status: 'denied' });
			expect(
				await run((ports) => secured.register(ports, request(), { ...credentials, name: 'Local' })),
			).toEqual({ status: 'disabled' });
			expect(
				await run((ports) =>
					secured.requestPasswordReset(ports, first, user.email, { link: '/reset-password' }),
				),
			).toEqual({ status: 'accepted' });
			expect(
				await run((ports) => secured.resetPassword(ports, first, { email: user.email, password })),
			).toEqual({ status: 'invalid' });

			const profile = {
				email: user.email,
				name: 'Enterprise',
				providerUserId: 'company-account',
				providerScope: JSON.stringify([idp.url.origin, 'workspace-one', '']),
			};

			const { bindingKey, providerKey } = enterpriseIdentityBinding(
				1,
				'oidc',
				profile.providerScope,
				profile.providerUserId,
			);

			await admin.unsafe(
				'INSERT INTO auth_external_identities (binding_key, provider_key, workspace_id, user_id) VALUES ($1, $2, 1, $3)',
				[bindingKey, providerKey, user.id],
			);
			expect(
				await run((ports) => secured.completeSsoLogin(ports, second, profile, 'oidc'), 2),
			).toEqual({ status: 'denied' });
			const challenged = await run((ports) =>
				secured.completeSsoLogin(ports, first, profile, 'oidc'),
			);

			if (challenged.status !== 'challenge') {
				throw new Error('Expected enterprise sign-in to require MFA.');
			}

			const pending = cookieOf(challenged.response.headers.getSetCookie()[0] ?? '');

			const secondPending = new Request(second, { headers: { cookie: pending } });

			const firstPending = new Request(first, { headers: { cookie: pending } });

			expect(await run((ports) => secured.hasPendingMfa(ports, secondPending), 2)).toBe(false);
			expect(await run((ports) => secured.hasPendingMfa(ports, firstPending))).toBe(true);
			expect(
				await run(
					(ports) => secured.completeMfaChallenge(ports, secondPending, generateTotp(factor)),
					2,
				),
			).toMatchObject({ status: 'restart' });
			const signed = await run((ports) =>
				secured.completeMfaChallenge(ports, firstPending, generateTotp(factor)),
			);

			if (signed.status !== 'signed-in') {
				throw new Error('Expected enterprise MFA to issue a scoped session.');
			}

			const header = signed.response.headers.getSetCookie()[0] ?? '';

			const cookie = cookieOf(header);

			const authenticated = new Request(first, { headers: { cookie } });

			expect(header).toContain('Max-Age=240');
			expect(await (await currentUser(authenticated)).json()).toBe(user.id);
			expect(
				await (await currentUser(new Request(second, { headers: { cookie } }))).json(),
			).toBeNull();
			const logout = await run((ports) => secured.signOutBrowser(ports, authenticated, '/login'));

			expect(logout.status).toBe(302);
			expect(logout.headers.get('location')).toBe('/login');
			expect(logout.headers.getSetCookie()[0]).toContain('Max-Age=0');
			expect(
				await run((ports) => defined(protectedServices.session)(ports).authenticate(authenticated)),
			).toMatchObject({ status: 'invalid' });

			const unverifiedMfa = await run((ports) =>
				secured.completeSsoLogin(
					ports,
					first,
					{
						...profile,
						email: `mfa-enterprise-${++sequence}@example.test`,
						providerUserId: 'company-account-without-mfa',
					},
					'oidc',
				),
			);

			if (unverifiedMfa.status !== 'signed-in') {
				throw new Error('Expected the new directory account to start an enterprise session.');
			}

			// The provider's 240 seconds never outlive the application's own session length.
			const brief = createAccountServices(
				{ ...options, environment: { ...environment, SESSION_TTL_SECONDS: '60' } },
				browserConfig,
				directory,
			);

			const capped = await run((ports) =>
				brief.workflows.completeSsoLogin(
					ports,
					first,
					{
						...profile,
						email: `brief-enterprise-${++sequence}@example.test`,
						providerUserId: 'company-account-brief',
					},
					'oidc',
				),
			);

			expect(capped.status).toBe('signed-in');
			expect(capped.status === 'signed-in' && capped.response.headers.getSetCookie()[0]).toContain(
				'Max-Age=60',
			);

			const initialCookies = unverifiedMfa.response.headers.getSetCookie().map(cookieOf).join('; ');

			const initialRequest = new Request(first, { headers: { cookie: initialCookies } });

			const initial = await run((ports) =>
				defined(protectedServices.session)(ports).authenticate(initialRequest),
			);

			const initialScope = await run(async (ports) =>
				defined(protectedServices.session)(ports).store.sessionScopeFromRequest(initialRequest),
			);

			if (initial.status !== 'authenticated' || !initialScope) {
				throw new Error('Expected an authenticated connection-scoped browser session.');
			}

			const enrollment = await run((ports) =>
				secured.beginMfaEnrollment(ports, initial.user, request()),
			);

			// The session began with 240 seconds; the application now allows 60.
			const replaced = await run((ports) =>
				runWithAuthContext(initial.user, 'session', () =>
					brief.workflows.enrollMfa(ports, initialRequest, initial.user, {
						setupToken: enrollment.setupToken,
						code: generateTotp(enrollment.secret),
					}),
				),
			);

			if (replaced.status !== 'enrolled' || !replaced.setCookie) {
				throw new Error('Expected MFA enrollment to replace the current session.');
			}

			const replacement = new Request(first, { headers: { cookie: cookieOf(replaced.setCookie) } });

			const replacedScope = await run(async (ports) =>
				defined(protectedServices.session)(ports).store.sessionScopeFromRequest(replacement),
			);

			expect(replacedScope?.value).toBe(initialScope.value);
			expect(replacedScope?.expiresAt).toBeLessThanOrEqual(Date.now() + 60_000);
			expect(
				await run((ports) =>
					defined(protectedServices.session)(ports).authenticate(initialRequest),
				),
			).toMatchObject({ status: 'invalid' });

			discoveryAvailable = true;
			const redirected = await run((ports) => secured.signOutBrowser(ports, replacement, '/login'));

			expect(redirected.status).toBe(303);
			expect(redirected.headers.get('location')).toBe(
				`${idp.url.origin}/logout?client_id=workspace-one&post_logout_redirect_uri=https%3A%2F%2Fapp.test%2Flogin`,
			);
			expect(redirected.headers.getSetCookie()[0]).toContain('Max-Age=0');
		} finally {
			idp.stop(true);
		}
	});
});
