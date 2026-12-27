import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import {
	type AccountRequestPorts,
	type AccountServicesOptions,
	createAccountServices,
	defineAccountDirectory,
} from '#bootstrap/auth/accounts';
import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { runWithAuthContext } from '#core/auth/authContext';
import { verifyPassword } from '#core/auth/password';
import { hashApiToken } from '#core/auth/tokenHash';
import type { ExecutionPersistence } from '#core/contracts/persistence';
import { resolveFieldEncryptionKeyring } from '#core/crypto/fieldEncryption';
import { PersistenceError } from '#core/database/errors';
import { defineModel, field } from '#core/database/model';
import {
	ConflictError,
	ForbiddenError,
	UnprocessableEntityError,
	ValidationError,
} from '#core/errors/http';
import { hasValidSignature } from '#core/http/signedUrl';
import type { LogContext } from '#core/logging/logger';
import type { MailMessage } from '#core/mail/mailer';
import { hashRecoveryCode } from '#core/security/recoveryCodes';
import { AuthEvents } from '#core/security/securityEvents';
import { generateTotp } from '#core/security/totp';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import {
	ApiToken,
	AuthOneTimeToken,
	createAccountFlowSchema,
	userFields,
} from '../helpers/accountFlowFixture';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { createNativePersistenceApplication } from '../helpers/nativePersistenceApplication';
import { ensurePostgresAppRole } from '../helpers/postgresAppRole';

class ProfileUser extends defineModel({
	table: 'users',
	fields: { ...userFields, nickname: field.nullable(field.string()) },
}) {
	static $fillable = ['name', 'nickname'] as const;
	static $timestamps = false;
}

const secret = 'account-transitions-test-signing-secret';

const password = 'Test-Account1!';

const app = 'https://accounts.example.test:8443';

const email = 'account@example.test';

const login = { name: 'Test Account', email, password };

const request = new Request(app);

const directory = {
	encryptEmail: true,
	model: ProfileUser,
	tokenModel: ApiToken,
	oneTimeTokenModel: AuthOneTimeToken,
	rls: true,
	emailLookup: true,
	mfa: true,
	tenantColumn: true,
} as const;

const accounts = defineAccountDirectory(directory);

const plainAccounts = defineAccountDirectory({ ...directory, encryptEmail: false });

const keys = { KMS_ENCRYPTION_KEYRING: encryptionKeyring() };

const tokenConfig = {
	users: true,
	token: true,
	cookie: false,
	signedUrls: true,
	tenantTable: true,
	serverViews: false,
	guards: ['api'],
	registration: true,
	workspaceGrants: { owner: ['workspace:manage'], admin: ['workspace:manage'], member: [] },
} as const;

const browserConfig = {
	...tokenConfig,
	cookie: true,
	guards: ['session', 'api'],
	oidc: true,
} as const;

type Fixture = ReturnType<typeof accountFixture>;

function accountFixture(
	admin: SQL,
	owner: Awaited<ReturnType<typeof createNativePersistenceApplication>>,
	encryptEmail: boolean,
) {
	const invoke = createPersistenceInvocation(owner.application, 'main');

	const mails: MailMessage[] = [];

	const events: LogContext[] = [];

	const admission = { refusal: undefined as Response | undefined, refunds: 0, attempts: 0 };

	const dispatched: Promise<unknown>[] = [];

	const assertions = {
		info: (_message: string, context?: LogContext) => {
			if (context) {
				events.push(context);
			}
		},
		warn: (_message: string, context?: LogContext) => {
			if (context) {
				events.push(context);
			}
		},
	};

	const options: AccountServicesOptions = {
		environment: {
			APP_ENV: 'test',
			APP_URL: app,
			TOKEN_HASH_PEPPER: secret,
			OIDC_ISSUER: 'https://issuer.example.test',
			OIDC_CLIENT_ID: 'fixture-client',
			OIDC_CLIENT_SECRET: secret,
			OIDC_REDIRECT_URI: `${app}/auth/oidc/callback`,
			...keys,
			API_TOKEN_DEFAULT_EXPIRY_DAYS: '7',
		},
		production: false,
		allowDevHeaders: false,
		sessionSecret: secret,
		signatureSecret: secret,
		abilities: { admin: ['*'], member: ['read'] },
		roleAbilities: (role) => (role === 'admin' ? ['*'] : ['read']),
		authEvents: new AuthEvents(assertions),
		credentialAdmission: async (_request, _email, reservation) => {
			admission.attempts++;

			if (!admission.refusal) {
				reservation?.(async () => {
					admission.refunds++;
				});
			}

			return admission.refusal;
		},
		mail: {
			send: async (message) => {
				mails.push(message);
			},
		},
		runInTenant: async () => {},
		dispatchAccountMail: Object.assign(
			(tenantId: number, work: (ports: ExecutionPersistence) => Promise<void>) => {
				dispatched.push(
					invoke(
						{
							kind: 'command',
							tenant: { id: tenantId },
							actor: { kind: 'system', policy: 'integration.account-recovery' },
						},
						work,
					),
				);
			},
			{ send: (work: () => Promise<unknown>) => void dispatched.push(work()) },
		),
	};

	function run<T>(
		work: (ports: ExecutionPersistence & Pick<AccountRequestPorts, 'established'>) => Promise<T>,
		tenantId = 1,
		workspaceHostname?: string,
	) {
		return invoke(
			{
				kind: 'command',
				actor: { kind: 'system', policy: 'integration.account-transitions' },
			},
			(ports) =>
				work({
					...ports,
					established: {
						auth: { user: null, credentialSource: null },
						tenant: { id: tenantId, slug: tenantId === 1 ? 'one' : 'two' },
						memberships: [],
						...(workspaceHostname ? { workspaceHostname } : {}),
					},
				}),
		);
	}

	const selected = encryptEmail ? accounts : plainAccounts;

	const tokens = createAccountServices(options, tokenConfig, selected);

	const browser = createAccountServices(options, browserConfig, selected);

	const single = createAccountServices(
		options,
		{
			...tokenConfig,
			tenantTable: false,
			workspaceGrants: undefined,
		},
		defineAccountDirectory({ ...directory, encryptEmail, rls: false }),
	);

	async function register(address = email) {
		const created = await run((ports) =>
			tokens.workflows.register(
				ports,
				request,
				{ ...login, email: address },
				{ outcome: 'detailed' },
			),
		);

		if (created.status !== 'created') {
			throw new Error('Expected fixture account.');
		}

		return { id: created.id, authVersion: 0 };
	}

	async function account(id: number) {
		const [row] = await admin.unsafe<
			{
				email: string;
				email_lookup: string;
				nickname: string | null;
				password: string;
				auth_version: number;
				is_admin: boolean;
				email_verified_at: Date | null;
				session_valid_after: Date | null;
				mfa_enabled: boolean;
				mfa_secret: string | null;
				mfa_recovery_codes: string | null;
				mfa_last_totp_step: string | null;
			}[]
		>('SELECT * FROM users WHERE id = $1', [id]);

		if (!row) {
			throw new Error('Expected fixture account row.');
		}

		return row;
	}

	function mailLink(index = -1) {
		const body = mails.at(index)?.body;

		const url = body?.trim().split('\n').at(-1);

		if (!url) {
			throw new Error('Expected a signed link in the account mail.');
		}

		return new URL(url);
	}

	return {
		admin,
		run,
		register,
		account,
		mailLink,
		mails,
		events,
		admission,
		dispatched,
		tokens,
		browser,
		single,
	};
}

async function withAccounts(work: (fixture: Fixture) => Promise<void>, encryptEmail = true) {
	await withIsolatedPostgres(async (database) => {
		const admin = new SQL(postgresUrlOptions(database.url));

		const role = 'transitions_' + crypto.randomUUID().replaceAll('-', '');

		const rolePassword = crypto.randomUUID();

		const target = new URL(database.url);

		target.username = role;
		target.password = rolePassword;
		try {
			await createAccountFlowSchema(admin);
			await admin.unsafe('ALTER TABLE users ADD COLUMN nickname TEXT');
			await ensurePostgresAppRole(admin, { database: database.name, role, password: rolePassword });
			const owner = await createNativePersistenceApplication({
				default: 'main',
				connections: { main: { url: target.href } },
				models: [ProfileUser, ApiToken, AuthOneTimeToken],
				accountEmails: {
					model: ProfileUser,
					encrypted: encryptEmail,
					where: (email) =>
						(encryptEmail ? accounts : plainAccounts).bindEmails(keys).emailWhere(email),
				},
				fieldKeys: () => resolveFieldEncryptionKeyring(keys)?.keyring,
			});

			try {
				await work(accountFixture(admin, owner, encryptEmail));
			} finally {
				await owner.close();
			}
		} finally {
			try {
				const exists = await admin.unsafe('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);

				if (exists.length) {
					await admin.unsafe(`DROP OWNED BY ${role}`);
					await admin.unsafe(`DROP ROLE ${role}`);
				}
			} finally {
				await admin.close();
			}
		}
	}, 'account_transitions');
}

/** The ports of a request signed in as `id`; by default the account a link names. */
function signedIn<P extends Pick<AccountRequestPorts, 'established'>>(
	ports: P,
	link: Request,
	id = Number(new URL(link.url).searchParams.get('id')),
): P {
	const auth = { credentialSource: 'session' as const, user: { id, isActive: true } };

	return { ...ports, established: { ...ports.established, auth } };
}

test('a verification link verifies for the signed-in account it names alone', async () => {
	await withAccounts(async ({ run, register, browser, mailLink, account }) => {
		const other = await register('other@example.test');

		const flows = browser.workflows;

		const target = await register('target@example.test');

		await run((ports) => flows.sendVerification(ports, request, target, { link: '/verify-email' }));
		const link = new Request(mailLink().href);

		const verify = (id: number) =>
			run((ports) => flows.verifyEmail(signedIn(ports, link, id), link));

		expect(await verify(other.id)).toEqual({ status: 'other-account' });
		expect((await account(target.id)).email_verified_at).toBeNull();
		expect(await verify(target.id)).toEqual({ status: 'verified' });
		expect((await account(target.id)).email_verified_at).not.toBeNull();
		expect((await account(other.id)).email_verified_at).toBeNull();
		// The second click finds the address proven.
		expect(await verify(target.id)).toEqual({ status: 'verified' });
	});
});

test('detailed registration atomically issues an identity credential and a verified workspace invitation', async () => {
	await withAccounts(async ({ admin, run, account, mailLink, mails, tokens, single }) => {
		const flows = tokens.workflows;

		const invite = {
			outcome: 'detailed',
			workspace: 'invite',
			verificationLink: '/verify-email',
			profile: { nickname: 'Pat' },
			token: { expiresInDays: 2 },
		} as const;

		await expect(
			run((ports) => flows.register(ports, request, login, { token: {} })),
		).rejects.toThrow('detailed');
		await expect(
			run((ports) => single.workflows.register(ports, request, login, invite)),
		).rejects.toThrow('workspace application');
		for (const profile of [{ is_admin: true }, { arbitrary: 'Unsupported' }]) {
			await expect(
				run((ports) => flows.register(ports, request, login, { ...invite, profile })),
			).rejects.toBeInstanceOf(ValidationError);
		}

		await expect(
			run((ports) =>
				flows.register(ports, request, login, { ...invite, token: { expiresInDays: 8 } }),
			),
		).rejects.toThrow('token expiry');
		expect(await admin.unsafe('SELECT id FROM users')).toEqual([]);
		expect(await admin.unsafe('SELECT user_id FROM workspace_memberships')).toEqual([]);
		expect(await admin.unsafe('SELECT id FROM auth_one_time_tokens')).toEqual([]);
		expect(await admin.unsafe('SELECT id FROM api_tokens')).toEqual([]);
		expect(mails).toEqual([]);

		const created = await run(
			(ports) => flows.register(ports, request, login, invite),
			1,
			'community.example.test',
		);

		expect(created.status).toBe('created');

		if (created.status !== 'created' || !created.token) {
			throw new Error('Expected registration token.');
		}

		const user = { id: created.id, authVersion: 0 };

		expect(await account(user.id)).toMatchObject({
			nickname: 'Pat',
			is_admin: false,
			auth_version: 0,
			email_verified_at: null,
		});
		expect(
			await admin.unsafe(
				'SELECT name, tenant_id, abilities, token_hash, expires_at FROM api_tokens',
			),
		).toEqual([
			{
				name: 'Registration',
				tenant_id: null,
				abilities: '[]',
				token_hash: hashApiToken(created.token, secret),
				expires_at: created.expiresAt,
			},
		]);
		expect(
			await run((ports) =>
				tokens.metadata(ports).authenticate(
					new Request(app, {
						headers: { authorization: `Bearer ${created.token}` },
					}),
				),
			),
		).toMatchObject({ user: { id: user.id, authVersion: 0, abilities: [] } });
		expect(
			await admin.unsafe('SELECT tenant_id, user_id, role, status FROM workspace_memberships'),
		).toEqual([{ tenant_id: 1, user_id: user.id, role: 'member', status: 'invited' }]);
		await expect(
			run((ports) => single.workflows.acceptWorkspaceInvitation(ports, request, user)),
		).rejects.toThrow('workspace application');
		await expect(
			run((ports) => flows.acceptWorkspaceInvitation(ports, request, { ...user, authVersion: 1 })),
		).rejects.toBeInstanceOf(ConflictError);
		await expect(
			run((ports) => flows.acceptWorkspaceInvitation(ports, request, user)),
		).rejects.toBeInstanceOf(ForbiddenError);

		expect(mails.map((message) => message.to)).toEqual([email]);
		const link = mailLink();

		expect(link.origin).toBe('https://community.example.test:8443');
		expect(link.pathname).toBe('/verify-email');
		// The signature is what the route checks: it holds in the mail's workspace alone.
		expect(hasValidSignature(link, secret, { workspace: 1 })).toBe(true);
		expect(hasValidSignature(link, secret, { workspace: 2 })).toBe(false);
		expect(
			await run((ports) =>
				flows.verifyEmail(signedIn(ports, new Request(link.href)), new Request(link.href)),
			),
		).toEqual({
			status: 'verified',
		});
		expect(await run((ports) => flows.acceptWorkspaceInvitation(ports, request, user), 2)).toBe(
			false,
		);
		expect(await run((ports) => flows.acceptWorkspaceInvitation(ports, request, user))).toBe(true);
		expect(await run((ports) => flows.acceptWorkspaceInvitation(ports, request, user))).toBe(false);
		expect(
			await admin.unsafe('SELECT tenant_id, user_id, role, status FROM workspace_memberships'),
		).toEqual([{ tenant_id: 1, user_id: user.id, role: 'member', status: 'active' }]);
		expect(await run((ports) => flows.register(ports, request, login, invite))).toEqual({
			status: 'duplicate',
		});
	});
}, 30_000);

function cookieRequest(...cookies: string[]) {
	return new Request(app, {
		headers: { cookie: cookies.map((cookie) => cookie.split(';')[0]).join('; ') },
	});
}

function bearerRequest(token: string) {
	return new Request(app, { headers: { authorization: `Bearer ${token}` } });
}

async function startCredentials({ run, browser, tokens }: Fixture, address: string) {
	const session = await run((ports) =>
		browser.workflows.signIn(ports, request, { email: address, password }),
	);

	const token = await run((ports) =>
		tokens.workflows.issueToken(ports, request, {
			email: address,
			password,
			tokenName: 'personal',
			abilities: [],
		}),
	);

	if (session.status !== 'signed-in' || token.status !== 'issued') {
		throw new Error('Expected the account to start both credential types.');
	}

	return { session: cookieRequest(session.setCookie), token: bearerRequest(token.token) };
}

async function resetLink({ run, dispatched, mailLink, tokens }: Fixture, address: string) {
	expect(
		await run((ports) =>
			tokens.workflows.requestPasswordReset(ports, request, address, {
				link: '/reset-password',
			}),
		),
	).toEqual({ status: 'accepted' });
	await Promise.all(dispatched.splice(0, dispatched.length));

	return mailLink();
}

test('email and password changes require current proof and retire only the affected account credentials', async () => {
	await withAccounts(async (fixture) => {
		const { admin, run, register, mailLink, mails, account, browser, tokens, events, admission } =
			fixture;

		const flows = tokens.workflows;

		const user = await register();

		const otherEmail = 'other@example.test';

		const other = await register(otherEmail);

		const first = await startCredentials(fixture, email);

		const independent = await startCredentials(fixture, otherEmail);

		await run((ports) => flows.sendVerification(ports, request, user, { link: '/verify-email' }));
		const firstVerification = new Request(mailLink().href);

		expect(
			await run((ports) =>
				flows.verifyEmail(signedIn(ports, firstVerification), firstVerification),
			),
		).toEqual({
			status: 'verified',
		});
		const oldReset = await resetLink(fixture, email);

		const changedEmail = 'changed@example.test';

		const input = {
			currentPassword: password,
			newEmail: ' CHANGED@EXAMPLE.TEST ',
			verificationLink: '/verify-email',
		};

		const refused = new Response('Later', { status: 429 });

		admission.refusal = refused;
		const before = admission.refunds;

		expect(await run((ports) => flows.changeEmail(ports, request, user, input))).toEqual({
			status: 'refused',
			response: refused,
		});
		admission.refusal = undefined;
		await expect(
			run((ports) => flows.changeEmail(ports, request, { ...user, authVersion: 1 }, input)),
		).rejects.toBeInstanceOf(ConflictError);
		await expect(
			run((ports) =>
				flows.changeEmail(ports, request, user, { ...input, newEmail: 'missing-at-sign' }),
			),
		).rejects.toBeInstanceOf(ValidationError);
		expect(
			await run((ports) =>
				flows.changeEmail(ports, request, user, { ...input, currentPassword: 'mistaken' }),
			),
		).toEqual({ status: 'unconfirmed' });
		expect(
			await run((ports) =>
				flows.changeEmail(ports, request, user, { ...input, newEmail: otherEmail }),
			),
		).toEqual({ status: 'duplicate' });
		expect(mails).toHaveLength(2);
		expect(await account(user.id)).toMatchObject({
			auth_version: 0,
			email_verified_at: expect.any(Date),
		});
		expect(await run((ports) => browser.metadata(ports).authenticate(first.session))).toMatchObject(
			{ user: { id: user.id } },
		);
		expect(await run((ports) => tokens.metadata(ports).authenticate(first.token))).toMatchObject({
			user: { id: user.id },
		});

		expect(await run((ports) => flows.changeEmail(ports, request, user, input))).toEqual({
			status: 'pending',
		});
		expect(await account(user.id)).toMatchObject({
			auth_version: 0,
			email_verified_at: expect.any(Date),
		});
		expect(await run((ports) => browser.metadata(ports).authenticate(first.session))).toMatchObject(
			{ user: { id: user.id } },
		);
		expect(mails.map((message) => message.to)).toEqual([email, email, changedEmail]);
		// A mail counts as an attempt.
		expect(admission.refunds).toBe(before);
		const change = new Request(mailLink().href);

		expect(await run((ports) => flows.verifyEmail(signedIn(ports, change), change))).toEqual({
			status: 'changed',
		});
		const stored = await account(user.id);

		const newColumns = tokens.accounts.storedEmailColumns(changedEmail);

		expect(stored).toMatchObject({
			email_lookup: newColumns.email_lookup,
			auth_version: 1,
			email_verified_at: expect.any(Date),
			session_valid_after: expect.any(Date),
		});
		expect(stored.email).not.toContain(changedEmail);
		expect(tokens.accounts.revealEmail(stored.email)).toBe(changedEmail);
		expect(await run((ports) => browser.metadata(ports).authenticate(first.session))).toMatchObject(
			{ user: null },
		);
		expect(await run((ports) => tokens.metadata(ports).authenticate(first.token))).toMatchObject({
			user: null,
		});
		expect(await admin.unsafe('SELECT user_id FROM api_tokens')).toEqual([{ user_id: other.id }]);
		expect(await admin.unsafe('SELECT user_id FROM sessions')).toEqual([{ user_id: other.id }]);
		expect(await admin.unsafe('SELECT purpose FROM auth_one_time_tokens')).toEqual([]);
		expect(
			await run((ports) =>
				flows.resetPassword(ports, new Request(oldReset.href), { email, password: 'Denied1!' }),
			),
		).toEqual({ status: 'invalid' });
		expect(
			await run((ports) =>
				flows.verifyEmail(signedIn(ports, firstVerification), firstVerification),
			),
		).toEqual({
			status: 'invalid',
		});

		const current = { ...user, authVersion: 1 };

		const renewed = await startCredentials(fixture, changedEmail);

		const pending = await resetLink(fixture, changedEmail);

		const newPassword = ' e\u0301📦📦📦📦 ';

		for (const proposed of ['short', 'é'.repeat(129), '📦'.repeat(4), ' '.repeat(8)]) {
			await expect(
				run((ports) =>
					flows.changePassword(ports, request, current, {
						currentPassword: password,
						newPassword: proposed,
					}),
				),
			).rejects.toBeInstanceOf(ValidationError);
		}

		expect(
			await run((ports) =>
				flows.changePassword(ports, request, current, {
					currentPassword: password,
					newPassword,
				}),
			),
		).toEqual({ status: 'changed' });
		const persisted = await account(user.id);

		expect(persisted.auth_version).toBe(2);
		expect(await verifyPassword(newPassword, persisted.password)).toBe(true);
		expect(await verifyPassword(newPassword.trim(), persisted.password)).toBe(false);
		expect(await verifyPassword(password, persisted.password)).toBe(false);
		expect(
			await run((ports) => browser.metadata(ports).authenticate(renewed.session)),
		).toMatchObject({ user: null });
		expect(await run((ports) => tokens.metadata(ports).authenticate(renewed.token))).toMatchObject({
			user: null,
		});
		expect(await admin.unsafe('SELECT purpose FROM auth_one_time_tokens')).toEqual([]);
		expect(
			await run((ports) =>
				flows.resetPassword(ports, new Request(pending.href), {
					email: changedEmail,
					password: 'Denied2!',
				}),
			),
		).toEqual({ status: 'invalid' });
		expect(
			await run((ports) => browser.metadata(ports).authenticate(independent.session)),
		).toMatchObject({ user: { id: other.id, authVersion: 0 } });
		expect(
			await run((ports) => tokens.metadata(ports).authenticate(independent.token)),
		).toMatchObject({ user: { id: other.id, authVersion: 0 } });
		expect(events.filter((event) => String(event.event).startsWith('auth.account-'))).toEqual([
			{ event: 'auth.account-email-change', outcome: 'success', mechanism: 'signed-link' },
			{ event: 'auth.account-password-change', outcome: 'success', mechanism: 'password' },
		]);
	});
}, 30_000);

test('token MFA enrollment consumes its proposal and manages recovery codes with current assurance', async () => {
	await withAccounts(async ({ admin, run, register, account, tokens, events, admission }) => {
		const flows = tokens.workflows;

		const other = await register('other@example.test');

		const registered = await run((ports) =>
			flows.register(ports, request, login, {
				outcome: 'detailed',
				token: { name: 'Initial token' },
			}),
		);

		if (registered.status !== 'created' || !registered.token) {
			throw new Error('Expected initial identity credential.');
		}

		const priorRequest = bearerRequest(registered.token);

		const principal = await run(
			async (ports) => (await tokens.metadata(ports).authenticate(priorRequest)).user,
		);

		if (!principal?.tokenId) {
			throw new Error('Expected authenticated identity token.');
		}

		const proposal = await run((ports) => flows.beginMfaEnrollment(ports, principal, request));

		const otherProposal = await run((ports) => flows.beginMfaEnrollment(ports, other, request));

		// A header client keeps the setupToken itself: no setup cookie is issued to it.
		expect(
			await runWithAuthContext(principal, 'bearer', () =>
				run((ports) => flows.beginMfaEnrollment(ports, principal, priorRequest)),
			),
		).not.toHaveProperty('setCookie');

		const input = { setupToken: proposal.setupToken, code: 'not-a-code' };

		expect(flows.hasFreshConfirmation(priorRequest, principal)).toBe(false);
		expect(await run((ports) => flows.enrollMfa(ports, priorRequest, principal, input))).toEqual({
			status: 'unconfirmed',
		});
		const issued = await runWithAuthContext(principal, 'bearer', () =>
			run((ports) => flows.confirmPassword(ports, priorRequest, principal, password)),
		);

		if (issued.status !== 'issued') {
			throw new Error('Expected a header confirmation.');
		}

		const confirmedRequest = new Request(priorRequest, {
			headers: {
				authorization: priorRequest.headers.get('authorization') ?? '',
				'x-password-confirmation': issued.confirmation,
			},
		});

		const enroll = (change: { setupToken?: string; code?: string }) =>
			runWithAuthContext(principal, 'bearer', () =>
				run((ports) =>
					flows.enrollMfa(ports, confirmedRequest, principal, { ...input, ...change }),
				),
			);

		expect(await enroll({ setupToken: otherProposal.setupToken })).toEqual({
			status: 'invalid-setup',
		});
		expect(await enroll({})).toEqual({ status: 'invalid-code' });
		expect(await account(registered.id)).toMatchObject({
			auth_version: 0,
			mfa_enabled: false,
			mfa_secret: null,
		});

		const code = generateTotp(proposal.secret);

		const enrolled = await enroll({ code });

		if (enrolled.status !== 'enrolled' || !enrolled.token || !enrolled.recoveryCodes[0]) {
			throw new Error('Expected a replacement identity credential and recovery codes.');
		}

		expect(enrolled.setCookie).toBeUndefined();
		const replacementRequest = bearerRequest(enrolled.token);

		const replacement = await run(
			async (ports) => (await tokens.metadata(ports).authenticate(replacementRequest)).user,
		);

		if (!replacement?.tokenId) {
			throw new Error('Expected the new identity credential to authenticate.');
		}

		expect(replacement).toMatchObject({
			id: registered.id,
			authVersion: 1,
			mfaEnabled: true,
			abilities: [],
		});
		expect(replacement.tokenId).not.toBe(principal.tokenId);
		expect(await run((ports) => tokens.metadata(ports).authenticate(priorRequest))).toMatchObject({
			user: null,
		});
		const enrolledRow = await account(registered.id);

		expect(enrolledRow).toMatchObject({
			mfa_enabled: true,
			mfa_last_totp_step: expect.stringMatching(/^\d+$/),
			mfa_recovery_codes: JSON.stringify(
				enrolled.recoveryCodes.map((item) => hashRecoveryCode(item, secret)),
			),
			auth_version: 1,
		});
		expect(enrolledRow.mfa_secret).not.toBe(proposal.secret);
		expect(await run((ports) => flows.beginMfaEnrollment(ports, replacement, request))).toEqual({
			mfaEnabled: true,
			recoveryCodesRemaining: enrolled.recoveryCodes.length,
			secret: '',
			otpauth: '',
			setupToken: '',
		});
		const reissued = await runWithAuthContext(replacement, 'bearer', () =>
			run((ports) => flows.confirmPassword(ports, replacementRequest, replacement, password)),
		);

		if (reissued.status !== 'issued') {
			throw new Error('Expected the replacement credential to confirm.');
		}

		const reconfirmed = new Request(replacementRequest, {
			headers: {
				authorization: replacementRequest.headers.get('authorization') ?? '',
				'x-password-confirmation': reissued.confirmation,
			},
		});

		expect(
			await runWithAuthContext(replacement, 'bearer', () =>
				run((ports) => flows.enrollMfa(ports, reconfirmed, replacement, { ...input, code })),
			),
		).toEqual({
			status: 'already-enrolled',
		});
		await expect(
			run((ports) =>
				flows.issueToken(ports, request, {
					...login,
					tokenName: 'Replayed code',
					abilities: [],
					mfa_code: code,
				}),
			),
		).rejects.toBeInstanceOf(UnprocessableEntityError);
		expect(await admin.unsafe('SELECT name FROM api_tokens')).toEqual([{ name: 'MFA enrollment' }]);

		const management = { action: 'regenerate', code: enrolled.recoveryCodes[0], password } as const;

		await expect(
			run((ports) => flows.manageMfa(ports, priorRequest, principal, management)),
		).rejects.toBeInstanceOf(ConflictError);
		admission.refusal = new Response('Later', { status: 429 });
		expect(
			await run((ports) => flows.manageMfa(ports, replacementRequest, replacement, management)),
		).toEqual({
			status: 'refused',
			response: admission.refusal,
		});
		admission.refusal = undefined;
		expect(
			await run((ports) =>
				flows.manageMfa(ports, replacementRequest, replacement, {
					...management,
					password: 'mistaken',
				}),
			),
		).toEqual({
			status: 'unconfirmed',
		});
		expect(
			await run((ports) =>
				flows.manageMfa(ports, replacementRequest, replacement, { ...management, code: 'invalid' }),
			),
		).toEqual({
			status: 'invalid-code',
		});
		await admin.unsafe('UPDATE users SET is_admin = TRUE WHERE id = $1', [registered.id]);
		expect(
			await run((ports) =>
				flows.manageMfa(ports, replacementRequest, replacement, {
					...management,
					action: 'disable',
				}),
			),
		).toEqual({
			status: 'required',
		});
		await admin.unsafe('UPDATE users SET is_admin = FALSE WHERE id = $1', [registered.id]);
		expect(await account(registered.id)).toMatchObject({
			auth_version: 1,
			mfa_recovery_codes: enrolledRow.mfa_recovery_codes,
			mfa_last_totp_step: enrolledRow.mfa_last_totp_step,
		});
		const regenerated = await run((ports) =>
			flows.manageMfa(ports, replacementRequest, replacement, management),
		);

		if (
			regenerated.status !== 'changed' ||
			!regenerated.recoveryCodes[0] ||
			!regenerated.recoveryCodes[1]
		) {
			throw new Error('Expected regenerated recovery codes.');
		}

		expect(
			await run((ports) => tokens.metadata(ports).authenticate(replacementRequest)),
		).toMatchObject({ user: null });
		expect(await account(registered.id)).toMatchObject({
			auth_version: 2,
			mfa_enabled: true,
			mfa_secret: enrolledRow.mfa_secret,
			mfa_last_totp_step: enrolledRow.mfa_last_totp_step,
			mfa_recovery_codes: JSON.stringify(
				regenerated.recoveryCodes.map((item) => hashRecoveryCode(item, secret)),
			),
		});
		const issue = { ...login, tokenName: 'Current credential', abilities: [] };

		expect(
			await run((ports) =>
				flows.issueToken(ports, request, { ...issue, mfa_code: management.code }),
			),
		).toEqual({
			status: 'denied',
			error: 'mfa_invalid',
		});
		const admitted = await run((ports) =>
			flows.issueToken(ports, request, { ...issue, mfa_code: regenerated.recoveryCodes[0] }),
		);

		if (admitted.status !== 'issued') {
			throw new Error('Expected a current identity credential.');
		}

		const currentRequest = bearerRequest(admitted.token);

		const currentUser = await run(
			async (ports) => (await tokens.metadata(ports).authenticate(currentRequest)).user,
		);

		if (!currentUser) {
			throw new Error('Expected the current identity credential to authenticate.');
		}

		expect(
			await run((ports) =>
				flows.manageMfa(ports, currentRequest, currentUser, {
					action: 'disable',
					password,
					code: regenerated.recoveryCodes[1] ?? '',
				}),
			),
		).toEqual({ status: 'changed', recoveryCodes: [] });
		expect(await account(registered.id)).toMatchObject({
			auth_version: 3,
			mfa_enabled: false,
			mfa_secret: null,
			mfa_recovery_codes: null,
			mfa_last_totp_step: null,
		});
		expect(await run((ports) => tokens.metadata(ports).authenticate(currentRequest))).toMatchObject(
			{ user: null },
		);
		expect(await admin.unsafe('SELECT id FROM api_tokens')).toEqual([]);
		expect(events.filter((event) => String(event.event).startsWith('auth.mfa-'))).toEqual([
			{ event: 'auth.mfa-enrollment', outcome: 'success', mechanism: 'mfa' },
			{ event: 'auth.mfa-recovery-regenerated', outcome: 'success', mechanism: 'mfa' },
			{ event: 'auth.mfa-disabled', outcome: 'success', mechanism: 'mfa' },
		]);
	});
}, 30_000);

test('browser confirmation is bound to the current session when managing enrolled MFA', async () => {
	await withAccounts(async ({ run, register, account, browser }) => {
		const flows = browser.workflows;

		const user = await register();

		const signedIn = await run((ports) => flows.signIn(ports, request, login));

		if (signedIn.status !== 'signed-in') {
			throw new Error('Expected a browser session.');
		}

		const current = cookieRequest(signedIn.setCookie);

		const proposal = await run((ports) => flows.beginMfaEnrollment(ports, user, request));

		const input = { setupToken: proposal.setupToken, code: generateTotp(proposal.secret) };

		expect(flows.hasFreshConfirmation(current, user)).toBe(false);
		expect(await run((ports) => flows.enrollMfa(ports, current, user, input))).toEqual({
			status: 'unconfirmed',
		});
		const confirmed = await run((ports) =>
			runWithAuthContext(null, 'session', () =>
				flows.confirmPassword(ports, current, user, password),
			),
		);

		if (confirmed.status !== 'confirmed') {
			throw new Error('Expected the password to be confirmed.');
		}

		const fresh = cookieRequest(signedIn.setCookie, confirmed.setCookie);

		expect(flows.hasFreshConfirmation(fresh, user)).toBe(true);
		expect(flows.hasFreshConfirmation(cookieRequest(confirmed.setCookie), user)).toBe(false);
		expect(flows.hasFreshConfirmation(fresh, { ...user, authVersion: 1 })).toBe(false);

		const enrolled = await run((ports) => flows.enrollMfa(ports, fresh, user, input));

		if (enrolled.status !== 'enrolled' || !enrolled.setCookie || !enrolled.recoveryCodes[0]) {
			throw new Error('Expected replacement browser session and recovery codes.');
		}

		const modified = { ...user, authVersion: 1 };

		const next = cookieRequest(enrolled.setCookie);

		const management = { action: 'disable', code: enrolled.recoveryCodes[0] } as const;

		expect(await run((ports) => flows.manageMfa(ports, fresh, modified, management))).toEqual({
			status: 'unconfirmed',
		});
		expect(await run((ports) => browser.metadata(ports).authenticate(current))).toMatchObject({
			user: null,
		});
		expect(await run((ports) => browser.metadata(ports).authenticate(next))).toMatchObject({
			user: { id: user.id, authVersion: 1, mfaEnabled: true },
		});
		const reconfirmed = await run((ports) =>
			runWithAuthContext(null, 'session', () =>
				flows.confirmPassword(ports, next, modified, password),
			),
		);

		if (reconfirmed.status !== 'confirmed') {
			throw new Error('Expected fresh browser confirmation.');
		}

		expect(
			await run((ports) =>
				flows.manageMfa(
					ports,
					cookieRequest(enrolled.setCookie ?? '', reconfirmed.setCookie),
					modified,
					management,
				),
			),
		).toEqual({
			status: 'changed',
			recoveryCodes: [],
		});
		expect(await account(user.id)).toMatchObject({
			auth_version: 2,
			mfa_enabled: false,
			mfa_secret: null,
		});
		expect(await run((ports) => browser.metadata(ports).authenticate(next))).toMatchObject({
			user: null,
		});
	});
}, 30_000);

test('enterprise provisioning propagates database failures without creating a partial identity', async () => {
	await withAccounts(async ({ admin, run, browser, events }) => {
		await admin.unsafe(
			'ALTER TABLE users ADD CONSTRAINT nickname_required CHECK (nickname IS NOT NULL)',
		);
		const profile = {
			email,
			name: 'Provider account',
			providerScope: JSON.stringify(['https://issuer.example.test', 'fixture-client', '']),
			providerUserId: 'subject-7',
		};

		await expect(
			run((ports) => browser.workflows.completeSsoLogin(ports, request, profile, 'oidc')),
		).rejects.toBeInstanceOf(PersistenceError);
		expect(await admin.unsafe('SELECT id FROM users')).toEqual([]);
		expect(await admin.unsafe('SELECT user_id FROM auth_external_identities')).toEqual([]);
		expect(await admin.unsafe('SELECT user_id FROM workspace_memberships')).toEqual([]);
		expect(await admin.unsafe('SELECT user_id FROM sessions')).toEqual([]);
		expect(events).toEqual([]);

		await admin.unsafe('ALTER TABLE users DROP CONSTRAINT nickname_required');
		const retried = await run((ports) =>
			browser.workflows.completeSsoLogin(ports, request, profile, 'oidc'),
		);

		expect(retried.status).toBe('signed-in');
		const users = await admin.unsafe<{ id: number }[]>('SELECT id FROM users');

		expect(users).toHaveLength(1);
		expect(
			await admin.unsafe('SELECT user_id, workspace_id FROM auth_external_identities'),
		).toEqual([{ user_id: users[0]?.id, workspace_id: 1 }]);
		expect(await admin.unsafe('SELECT user_id, role, status FROM workspace_memberships')).toEqual([
			{ user_id: users[0]?.id, role: 'member', status: 'invited' },
		]);
		expect(events).toEqual([{ event: 'auth.login', outcome: 'success', mechanism: 'oidc' }]);
	});
}, 30_000);

test('a verification link whose stored address cannot be read is invalid', async () => {
	await withAccounts(async ({ admin, run, register, browser, mailLink, account }) => {
		const target = await register();

		const flows = browser.workflows;

		await run((ports) => flows.sendVerification(ports, request, target, { link: '/verify-email' }));
		const link = new Request(mailLink().href);

		for (const stored of ["left(email, -4) || 'AAAA'", 'NULL']) {
			await admin.unsafe(`UPDATE auth_one_time_tokens SET email = ${stored}`);
			expect(await run((ports) => flows.verifyEmail(signedIn(ports, link), link))).toEqual({
				status: 'invalid',
			});
		}

		expect((await account(target.id)).email_verified_at).toBeNull();
		expect(await admin.unsafe('SELECT consumed_at FROM auth_one_time_tokens')).toEqual([
			{ consumed_at: null },
		]);
	});
}, 30_000);

test('an email change keeps the lookup of a plain address in step', async () => {
	await withAccounts(async ({ admin, run, register, tokens, account }) => {
		const user = await register();

		await run((ports) =>
			tokens.workflows.sendVerification(ports, request, user, { link: '/verify-email' }),
		);

		expect(
			await run((ports) =>
				tokens.workflows.changeEmail(ports, request, user, {
					currentPassword: password,
					newEmail: ' MOVED@example.test ',
				}),
			),
		).toEqual({ status: 'changed' });
		expect(await account(user.id)).toMatchObject({
			email: 'moved@example.test',
			email_lookup: 'moved@example.test',
		});
		// A link mailed to the earlier address ends with it.
		expect(await admin.unsafe('SELECT id FROM auth_one_time_tokens')).toEqual([]);
	}, false);
});
