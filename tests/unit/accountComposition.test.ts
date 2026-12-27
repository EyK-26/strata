import { expect, test } from 'bun:test';

import {
	accountProvider,
	type AccountServicesOptions,
	createAccountServices,
	createGuestServices,
	defineAccountDirectory,
} from '#bootstrap/auth/accounts';
import { establishedAuthReader } from '#core/auth/authReader';
import { OidcProvider } from '#core/auth/oauth/oidcProvider';
import { hashPassword } from '#core/auth/password';
import { hashApiToken } from '#core/auth/tokenHash';
import type { ExecutionPersistence } from '#core/contracts/persistence';
import {
	createCsrfTokenCookie,
	resolveCsrfTokenForRequest,
	verifyCsrfToken,
} from '#core/http/csrfToken';
import { currentRequestMeta, runWithRequestMeta } from '#core/http/requestMetaContext';
import type { MailMessage, MailSender } from '#core/mail/mailer';
import { hashRecoveryCode } from '#core/security/recoveryCodes';

import { createHttpPersistence } from '../../src/bootstrap/httpPersistence';
import type {
	MetadataFactory,
	PersistenceInvocation,
} from '../../src/bootstrap/persistenceContracts';
import { emailCipher } from '../helpers/emailCipher';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { openingRoute } from '../helpers/openingRoute';
import { withPolicyPersistence } from '../helpers/policyPersistence';

const secret = 'synthetic-key-for-account-bootstrap-tests';

const sent: MailMessage[] = [];

const mail: MailSender = {
	send: async (message) => {
		sent.push(message);
	},
};

const options: AccountServicesOptions = {
	environment: {
		APP_ENV: 'test',
		TOKEN_HASH_PEPPER: secret,
		AUTH_BASIC_ENABLED: 'true',
	},
	production: false,
	allowDevHeaders: false,
	sessionSecret: secret,
	abilities: { admin: ['*'], member: ['read'] },
	roleAbilities: () => ['read'],
	mail,
	runInTenant: async () => {},
	dispatchAccountMail: Object.assign(() => {}, { send() {} }),
};

const config = {
	users: true,
	token: true,
	cookie: false,
	signedUrls: true,
	tenantTable: false,
	serverViews: false,
	guards: ['api'],
} as const;

test('an application whose accounts have MFA is refused without a keyring, also outside production', () => {
	const compose = (mfa: boolean) => {
		const accounts = defineAccountDirectory({
			model: class User {} as never,
			tokenModel: class ApiToken {} as never,
			oneTimeTokenModel: class AuthOneTimeToken {} as never,
			rls: false,
			emailLookup: false,
			encryptEmail: false,
			mfa,
		});

		return () => createAccountServices(options, config, accounts);
	};

	expect(compose(true)).toThrow('MFA secrets require KMS_ENCRYPTION_KEYRING.');
	expect(compose(false)).not.toThrow();
});

test('a stateless account service refuses browser CSRF rotation', () => {
	const { accounts } = fixture(false);

	const { workflows } = createAccountServices(options, config, accounts);

	const response = new Response('body');

	expect(() => workflows.rotateBrowserCsrf(response)).toThrow('require CSRF configuration');
	expect(response.headers.getSetCookie()).toEqual([]);
});

test('a same-response browser form reads the rotated CSRF token from request metadata', async () => {
	const { accounts } = fixture(false);

	const services = createAccountServices(
		options,
		{ ...config, cookie: true, guards: ['session', 'api'] },
		accounts,
	);

	const old = createCsrfTokenCookie(services.csrf);

	const request = new Request('http://localhost/mfa', {
		headers: { cookie: old.cookie.split(';')[0] ?? '' },
	});

	const result = await runWithRequestMeta(
		{
			request,
			ipAddress: null,
			userAgent: null,
			csrfToken: old.token,
			resolveCsrfToken: () => old.token,
			requestId: 'original',
		},
		async () => {
			const response = await services.workflows.rotateBrowserCsrf(async () => {
				await Promise.resolve();
				const token = resolveCsrfTokenForRequest(request, services.csrf);

				expect(currentRequestMeta().requestId).toBe('original');
				expect(currentRequestMeta().csrfToken).toBe(token);

				return new Response(new URLSearchParams({ _token: token }));
			});

			expect(resolveCsrfTokenForRequest(request, services.csrf)).toBe(old.token);

			return response;
		},
	);

	const token = (await result.formData()).get('_token');

	const cookies = result.headers.getSetCookie();

	expect(typeof token).toBe('string');
	expect(token).not.toBe(old.token);
	expect(cookies).toHaveLength(1);
	const submit = new Request(request.url, { headers: { cookie: cookies[0]?.split(';')[0] ?? '' } });

	expect(verifyCsrfToken(submit, String(token), services.csrf)).toBe(true);
	expect(verifyCsrfToken(submit, old.token, services.csrf)).toBe(false);
});

test('account service selection wires SCIM discovery with the configured application origin', async () => {
	const { ports, accounts } = fixture(false);

	const appUrl = 'https://accounts.example.test';

	const services = createAccountServices(
		{
			...options,
			environment: { ...options.environment, APP_URL: appUrl },
		},
		{ ...config, scim: true },
		accounts,
	);

	const response = await services.scim(new Request(`${appUrl}/scim/v2/ServiceProviderConfig`), {
		...ports,
		auth: establishedAuthReader,
		established: {
			auth: { user: null, credentialSource: null },
			tenant: { id: 1, slug: 'default' },
			memberships: [],
		},
	});

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		meta: {
			resourceType: 'ServiceProviderConfig',
			location: `${appUrl}/scim/v2/ServiceProviderConfig`,
		},
		patch: { supported: true },
	});
});

function fixture(rls = true, emailLookup = false, encryptEmail = false) {
	const model = class User {};

	const tokenModel = class ApiToken {};

	const accounts = defineAccountDirectory({
		model: model as never,
		tokenModel: tokenModel as never,
		oneTimeTokenModel: class AuthOneTimeToken {} as never,
		rls,
		emailLookup,
		encryptEmail,
	});

	const scopes: unknown[] = [];

	const writes: unknown[] = [];

	const account: Record<string, unknown> = {
		id: 7,
		name: 'Pat',
		email: 'p@example.test',
		auth_version: 2,
		is_active: true,
		is_admin: true,
		mfa_enabled: false,
		email_verified_at: null,
	};

	const token: Record<string, unknown> = {
		id: 3,
		user_id: 7,
		token_hash: hashApiToken('opaque', secret),
		abilities: '["read"]',
		expires_at: new Date(Date.now() + 60000),
		last_used_at: null,
	};

	const child = {
		dialect: {
			timestampValue: (d: Date) => d,
			placeholder: (n: number) => `$${n}`,
			returningClause: () => ' RETURNING id',
			quoteIdentifier: (name: string) => name,
		},
		execute: async (query: unknown) => {
			writes.push(query);

			return [{ id: 7, slug: 'selected' }];
		},
		table: (selected: unknown) => {
			expect(selected).toBe(tokenModel);

			return {
				where: (where: unknown) => ({
					update: (values: unknown) => writes.push({ values, filter: { where } }),
				}),
			};
		},
		model: (type: unknown) => {
			expect(type === model || type === tokenModel).toBe(true);
			const row = type === model ? account : token;

			const loaded = { get: (key: string) => row[key] };

			return {
				find: async (id: number) => (id === row.id ? loaded : null),
				where: (fields: Record<string, unknown>) => {
					const first = async () =>
						Object.entries(fields).every(([k, v]) => row[k] === v) ? loaded : null;

					return {
						first,
						lockForUpdate: () => {
							writes.push('lock');

							return { first };
						},
					};
				},
				definition: { table: type },
			};
		},
	};

	const database = {
		...child,
		transaction: (run: (transaction: typeof child) => unknown) => run(child),
	};

	const ports = {
		database,
		policy: {
			run: (selected: unknown, scope: unknown, run: (transaction: typeof child) => unknown) => {
				expect(selected).toBe(database);
				scopes.push(scope);

				return run(child);
			},
		},
	} as unknown as ExecutionPersistence;

	return { ports, accounts, account, token, scopes, writes, child };
}

test('administrators require both assurance factors, and password checks cannot bypass enrollment', async () => {
	const { ports, accounts, account, child, writes } = fixture(false);

	const plaintext = accounts.bindAccounts({}, secret);

	const directory = plaintext.directory(ports);

	account.password = await hashPassword('test-password');
	for (const mfa of [false, true]) {
		for (const verified of [null, new Date()]) {
			account.mfa_enabled = mfa;
			account.email_verified_at = verified;
			expect((await directory.findByIdOrThrow(7)).role).toBe(mfa && verified ? 'admin' : 'member');
		}
	}

	expect(await directory.verifyCredentials(' P@example.test ', 'test-password')).toBeNull();
	account.mfa_enabled = false;
	expect((await directory.verifyCredentials('p@example.test', 'test-password'))?.role).toBe(
		'member',
	);
	expect(await directory.verifyCredentials('p@example.test', 'wrong')).toBeNull();
	expect(await directory.findByEmail('unknown')).toBeNull();
	await expect(directory.findByIdOrThrow(6)).rejects.toThrow();
	await plaintext.runWithLockedAuthUser(ports, 7, async (user, selected) => {
		expect(Object.is(selected.database, child)).toBe(true);
		expect(user?.id).toBe(7);
	});
	expect(writes).toEqual(['lock']);
	// A stored state that is missing or of another type reads as an inactive account, never a throw.
	for (const version of [-1, null, undefined, '2', 1.5, Number.MAX_SAFE_INTEGER + 1]) {
		account.auth_version = version;
		expect(await directory.findByIdOrThrow(7)).toMatchObject({
			is_active: false,
			auth_version: -1,
		});
	}

	account.auth_version = 2;
	expect(await directory.findByIdOrThrow(7)).toMatchObject({ is_active: true, auth_version: 2 });
	// PostgreSQL returns BOOLEAN columns as booleans; numeric forms fail closed.
	for (const active of [1, 0, '1', null, undefined]) {
		account.is_active = active;
		expect(await directory.findByIdOrThrow(7)).toMatchObject({
			is_active: false,
			auth_version: 2,
		});
	}

	account.is_active = true;
	account.mfa_enabled = 1;
	expect((await directory.findByIdOrThrow(7)).mfa_enabled).toBe(false);
	for (const id of [0, ' ']) {
		expect(() => accounts.withAuthIdentifier(ports, id, () => null)).toThrow('identifier');
	}
});

test('encrypted account emails are written as plaintext to the model and sealed for SQL', async () => {
	const environment = { KMS_ENCRYPTION_KEYRING: encryptionKeyring() };

	const cipher = emailCipher(environment);

	expect(() => fixture(true, false, true)).toThrow('encryptEmail needs the users.email_lookup');
	expect(() => fixture(true, true, true).accounts.bindEmails({})).toThrow(
		'users.email is encrypted: set KMS_ENCRYPTION_KEYRING.',
	);

	const { ports, accounts, account, scopes } = fixture(true, true, true);

	const emails = accounts.bindAccounts(environment, secret);

	// The model layer encrypts what it is given.
	expect(emails.emailColumns(' P@Example.test ')).toEqual({ email: 'p@example.test' });

	const stored = emails.storedEmailColumns(' P@Example.test ');

	const lookup = cipher.emailLookupForQuery('p@example.test');

	expect(stored.email.startsWith('enc:v2:')).toBe(true);
	expect(stored.email_lookup).toBe(lookup);
	expect(emails.emailWhere('P@example.test ')).toEqual({ email_lookup: lookup });
	expect(emails.emailIdentifier('P@example.test')).toBe(lookup);
	expect(emails.revealEmail(stored.email)).toBe('p@example.test');

	Object.assign(account, { email_lookup: lookup });
	const found = await emails.directory(ports).findByEmail(' P@EXAMPLE.test');

	expect(found?.email).toBe(String(account.email));
	expect(scopes).toContainEqual({ kind: 'identifier', identifier: lookup });
});

test('plaintext account emails are stored normalized, with or without a lookup column', () => {
	const withoutLookup = fixture(false, false).accounts.bindEmails({});

	expect(withoutLookup.emailColumns(' A@Example.TEST ')).toEqual({ email: 'a@example.test' });
	expect(withoutLookup.emailWhere(' A@Example.TEST ')).toEqual({ email: 'a@example.test' });
	expect(withoutLookup.emailIdentifier(' A@Example.TEST ')).toBe('a@example.test');

	const withLookup = fixture(false, true).accounts.bindEmails({});

	expect(withLookup.emailColumns(' A@Example.TEST ')).toEqual({
		email: 'a@example.test',
		email_lookup: 'a@example.test',
	});
	expect(withLookup.emailIdentifier(' A@Example.TEST ')).toBe('a@example.test');
});

test('opaque tokens select the hash and account separately and compare the prior touch', async () => {
	const { ports, accounts, account, token, writes, scopes } = fixture();

	const directory = accounts.bindAccounts({}, secret).directory(ports);

	expect(await directory.resolveUserFromToken('opaque')).toMatchObject({
		id: 7,
		role: 'member',
		abilities: ['read'],
		tokenId: 3,
	});
	expect(scopes).toEqual(
		[token.token_hash, 7].map((identifier) => ({ kind: 'identifier', identifier })),
	);
	expect(writes).toEqual([
		{
			values: { last_used_at: expect.any(Date) },
			filter: { where: { id: 3, user_id: 7, token_hash: token.token_hash, last_used_at: null } },
		},
	]);
	token.last_used_at = new Date();
	expect(await directory.resolveUserFromToken('opaque')).not.toBeNull();
	account.is_active = false;
	expect(await directory.resolveUserFromToken('opaque')).toBeNull();
	token.expires_at = new Date(0);
	expect(await directory.resolveUserFromToken('opaque')).toBeNull();
	expect(await directory.resolveUserFromToken('missing')).toBeNull();
	expect(writes).toHaveLength(1);
});

test('an empty token, or any token of an application without API tokens, reads nothing', async () => {
	const { ports, accounts, scopes } = fixture();

	const sessionOnly = defineAccountDirectory({
		model: class User {} as never,
		oneTimeTokenModel: class AuthOneTimeToken {} as never,
		rls: true,
		emailLookup: false,
	});

	const resolve = (selected: typeof accounts | typeof sessionOnly, value: string) =>
		selected.bindAccounts({}, secret).directory(ports).resolveUserFromToken(value);

	expect(await resolve(accounts, '')).toBeNull();
	expect(await resolve(sessionOnly, 'opaque')).toBeNull();
	expect(scopes).toEqual([]);
});

test('guard composition scopes one-time recovery writes and fails closed on missing admission', async () => {
	const { ports, accounts, account, writes, scopes } = fixture();

	const request = new Request('http://localhost', {
		headers: {
			authorization: `Basic ${btoa('p@example.test:password')}`,
			'x-mfa-code': 'recover-me',
		},
	});

	account.mfa_enabled = true;
	account.password = await hashPassword('password');
	account.mfa_recovery_codes = JSON.stringify([hashRecoveryCode('recover-me', secret)]);
	const services = createAccountServices(
		{ ...options, credentialAdmission: async () => undefined },
		config,
		accounts,
	);

	expect((await services.metadata(ports).authenticate(request)).user?.id).toBe(7);
	expect(scopes.at(-1)).toEqual({ kind: 'identifier', identifier: 7 });
	expect(writes).toContainEqual(
		expect.objectContaining({ params: ['[]', 7, account.mfa_recovery_codes] }),
	);
	const closed = createAccountServices(options, config, accounts);

	// Capabilities the guards did not select are absent, not members that throw when used.
	for (const capability of ['flash', 'session', 'saml', 'oidc']) {
		expect(capability in closed).toBe(false);
	}

	expect((await closed.credentialAdmission(request))?.status).toBe(503);
	expect(await closed.accounts.directory(ports).findByEmail('missing')).toBeNull();
	// A selected cookie guard still requires its secret at composition.
	expect(() =>
		createAccountServices(
			{ ...options, sessionSecret: ' ' },
			{ ...config, cookie: true, guards: ['session', 'api'] },
			accounts,
		),
	).toThrow('SESSION_SECRET');
	expect(() => createAccountServices(options, { ...config, token: false }, accounts)).toThrow(
		'models',
	);
});

test('cookie assurance reads current account state and uses application-owned SAML configuration', async () => {
	const { accounts } = fixture();

	const services = createAccountServices(
		{
			...options,
			environment: {
				...options.environment,
				AUTH_BASIC_ENABLED: 'false',
				SAML_IDP_SSO_URL: 'https://example.test',
				SAML_IDP_CERT: 'cert',
				SAML_SP_ENTITY_ID: 'app',
				SAML_ACS_URL: 'https://example.test/acs',
				SAML_IDP_ISSUER: 'issuer',
			},
		},
		{
			...config,
			cookie: true,
			serverViews: true,
			guards: ['session', 'api'],
			workspaceGrants: { owner: ['manage'], admin: [], member: [] },
			saml: true,
		},
		accounts,
	);

	const row = {
		id: 7,
		name: 'Pat',
		email: 'p@example.test',
		is_active: true,
		auth_version: 1,
		is_admin: true,
		email_verified_at: new Date(),
		mfa_enabled: false,
	};

	await withPolicyPersistence(
		{
			async unsafe<T>(query: string): Promise<T[]> {
				if (query.includes('FROM sessions')) {
					return [{ user_id: 7, auth_version: 1 }] as T[];
				}

				return query.includes('FROM users') ? ([row] as T[]) : [];
			},
		},
		async (ports) => {
			expect(services.flash).toBeDefined();
			const established = {
				auth: { user: null, credentialSource: null },
				tenant: { id: 1, slug: 'default' },
				memberships: [],
			};

			expect(
				services.saml(new Request('https://example.test/'), { ...ports, established })?.provider,
			).toBeDefined();
			const session = services.session(ports);

			const { setCookie } = await session.signIn(row);

			const request = new Request('http://localhost', {
				headers: { cookie: setCookie.split(';')[0] ?? '' },
			});

			expect((await session.resolve(request))?.role).toBe('member');
			row.mfa_enabled = true;
			expect((await services.metadata(ports).authenticate(request)).user?.role).toBe('admin');
			Reflect.deleteProperty(row, 'email_verified_at');
			expect((await session.resolve(request))?.role).toBe('member');
		},
	);
});

test('guest and account metadata distinguish a default tenant from database selection', async () => {
	const { ports, accounts } = fixture(false);

	expect(() => createGuestServices(options, config)).toThrow('empty guard');
	for (const tenantTable of [true, false]) {
		const guest = createGuestServices(options, {
			...config,
			users: false,
			serverViews: tenantTable,
			token: false,
			guards: [],
			tenantTable,
		});

		const app = createAccountServices(options, { ...config, tenantTable }, accounts);

		for (const meta of [guest.metadata(ports), app.metadata(ports)]) {
			expect((await meta.authenticate(new Request('http://localhost'))).user).toBeNull();
			expect(
				await meta.memberships({ isActive: true, authVersion: 0, id: 7, role: 'member' }),
			).toEqual([]);
			expect(meta.workspaceAbilities('owner')).toEqual([]);
			expect(await meta.tenant(7)).toEqual(
				tenantTable ? { id: 7, slug: 'selected' } : { id: 7, slug: 'default' },
			);
		}
	}
});

test('account metadata uses the injected tenant directory when tenancy is enabled', async () => {
	const { ports, accounts } = fixture();

	const app = createAccountServices(
		{ ...options, resolveTenant: async (id) => (id === 7 ? { id, slug: 'operations' } : null) },
		{ ...config, tenantTable: true },
		accounts,
	);

	const lookup = app.metadata(ports);

	expect(await lookup.tenant(7)).toEqual({ id: 7, slug: 'operations' });
	expect(await lookup.tenant(8)).toBeNull();
});

test('a configured OIDC provider is shared by requests on its workspace callback host', () => {
	const { accounts } = fixture(false);

	const cookie = { ...config, cookie: true, guards: ['session', 'api'], oidc: true } as const;

	const request = new Request('https://app.example.test/auth/oidc');

	const environment = {
		...options.environment,
		OIDC_ISSUER: 'https://idp.example.test',
		OIDC_CLIENT_ID: 'client',
		OIDC_CLIENT_SECRET: 'client-secret',
		OIDC_REDIRECT_URI: 'https://app.example.test/auth/oidc/callback',
	};

	const services = createAccountServices({ ...options, environment }, cookie, accounts);

	const selected = services.oidc(request, 1);

	expect(selected?.provider).toBeInstanceOf(OidcProvider);
	expect(selected?.provider).toBe(services.oidc(request, 1)?.provider);
	expect(services.oidc(request, 2)).toBeUndefined();
	for (const missing of ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET']) {
		expect(
			createAccountServices(
				{ ...options, environment: { ...environment, [missing]: ' ' } },
				cookie,
				accounts,
			).oidc(request, 1),
		).toBeUndefined();
	}

	expect('oidc' in createAccountServices(options, config, accounts)).toBe(false);
});

test('account mail goes through the application sender, never a driver built from the environment', async () => {
	const { accounts } = fixture(false);

	// SMTP without a host would fail if the services built their own driver.
	const environment = { ...options.environment, MAIL_DRIVER: 'smtp' };

	const services = createAccountServices({ ...options, environment }, config, accounts);

	expect(services.mail).toBe(mail);
	sent.length = 0;
	await services.mail.send({ to: 'p@example.test', subject: 'Verify', body: 'link' });
	expect(sent).toEqual([{ to: 'p@example.test', subject: 'Verify', body: 'link' }]);

	// Password reset dispatch is required.
	for (const dispatch of [undefined, 'later']) {
		expect(() =>
			createAccountServices(
				{ ...options, dispatchAccountMail: dispatch as never },
				config,
				accounts,
			),
		).toThrow('Account services require account mail dispatch.');
	}

	expect(() =>
		createAccountServices({ ...options, runInTenant: undefined as never }, config, accounts),
	).toThrow('Account services require a tenant runner.');

	for (const missing of [undefined, null, {}, { send: 'not a function' }]) {
		expect(() =>
			createAccountServices({ ...options, mail: missing as never }, config, accounts),
		).toThrow('application mail sender');
	}
});

test('an account directory requires its one-time token model at definition', () => {
	// A directory from before the account workflows (no one-time token model) fails at boot.
	for (const oneTimeTokenModel of [undefined, null, {}]) {
		expect(() =>
			defineAccountDirectory({
				model: class User {} as never,
				tokenModel: class ApiToken {} as never,
				oneTimeTokenModel: oneTimeTokenModel as never,
				rls: false,
			}),
		).toThrow('defineAccountDirectory requires oneTimeTokenModel.');
	}
});

test('the account store requires the token pepper for every directory it builds', () => {
	const { accounts } = fixture(false);

	// Each input class the former `tokenPepper ?? ''` default accepted is now refused at composition.
	for (const pepper of [undefined, null, '', '   ', 42]) {
		expect(() => accounts.bindAccounts({}, pepper as never)).toThrow('TOKEN_HASH_PEPPER');
	}

	expect(typeof accounts.bindAccounts({}, secret).directory).toBe('function');
});

test('selected guards shape the account services type: present members need no assertion', () => {
	const { accounts } = fixture();

	const browser = createAccountServices(
		options,
		{
			...config,
			cookie: true,
			serverViews: true,
			guards: ['session', 'api'],
			workspaceGrants: { owner: [], admin: [], member: [] },
		},
		accounts,
	);

	// Compile-time contract: these members are typed as present for this configuration.
	const present: [unknown, unknown, unknown] = [
		browser.session,
		browser.flash.cookieName,
		browser.workspace.credentialCeiling,
	];

	expect(present.every((member) => member !== undefined)).toBe(true);

	const api = createAccountServices(options, config, accounts);

	// @ts-expect-error A token-only application has no session capability to call.
	expect(() => api.session()).toThrow();
	expect(api.workflows).toBe(api.workflows);
	expect(Object.isFrozen(api.workflows)).toBe(true);
});

test('under row-level security the workspace policy needs no configured grants', () => {
	const moduleWorkspaceGrants = { admin: ['tickets:delete'], owner: ['tickets:delete'] };

	const services = createAccountServices(
		{ ...options, moduleWorkspaceGrants },
		config,
		fixture().accounts,
	);

	expect(services.workspace?.abilities('member')).toEqual(['read']);
	expect(services.workspace?.abilities('admin')).toEqual([
		'read',
		'workspace:manage',
		'tickets:delete',
	]);
	const bare = createAccountServices(options, config, fixture().accounts).workspace;

	expect(bare?.abilities('owner')).toEqual(['read', 'workspace:manage']);
	expect(createAccountServices(options, config, fixture(false).accounts).workspace).toBeUndefined();
	expect(() =>
		createAccountServices(
			options,
			{ ...config, workspaceGrants: { owner: [], admin: [], member: [] } },
			fixture(false).accounts,
		),
	).toThrow('`workspaceGrants` adds abilities to workspace roles, which only tenancy "rls" has.');
});

test("module workspace grants join the configuration's and reach only the roles they name", () => {
	const { accounts } = fixture();

	const workspaceGrants = { owner: ['workspace:manage'], admin: ['workspace:manage'], member: [] };

	const moduleWorkspaceGrants = {
		admin: ['tickets:delete'],
		owner: ['tickets:delete', 'tickets:transfer'],
	};

	const services = createAccountServices(
		{ ...options, moduleWorkspaceGrants },
		{ ...config, workspaceGrants },
		accounts,
	);

	expect(services.workspace.abilities('member')).toEqual(['read']);
	expect(services.workspace.abilities('admin')).toEqual([
		'read',
		'workspace:manage',
		'tickets:delete',
	]);
	expect(services.workspace.abilities('owner')).toEqual([
		'read',
		'workspace:manage',
		'tickets:delete',
		'tickets:transfer',
	]);
	expect(services.workspace.credentialCeiling()).toEqual([
		'read',
		'workspace:manage',
		'tickets:delete',
		'tickets:transfer',
	]);
	// The configuration's own grants are not changed.
	expect(workspaceGrants.admin).toEqual(['workspace:manage']);

	// Without module grants, an application without workspaces keeps composing as before.
	const none = { admin: [], owner: [] };

	expect(
		createAccountServices(
			{ ...options, moduleWorkspaceGrants: none },
			config,
			fixture(false).accounts,
		).workspace,
	).toBeUndefined();
	expect(
		createAccountServices(
			{ ...options, moduleWorkspaceGrants: none },
			{ ...config, workspaceGrants },
			accounts,
		).workspace.abilities('admin'),
	).toEqual(['read', 'workspace:manage']);
});

test('module workspace grants are refused without workspace roles or when the configuration grants them', () => {
	const { accounts } = fixture(false);

	const workspaceAccounts = fixture().accounts;

	const workspaceGrants = { owner: [], admin: [], member: ['tickets:list'] };

	const without =
		'Modules grant workspace abilities, but there are no workspace roles to receive them';

	for (const moduleWorkspaceGrants of [
		{ admin: ['tickets:delete'], owner: ['tickets:delete'] },
		{ admin: [], owner: ['tickets:transfer'] },
	]) {
		expect(() =>
			createAccountServices({ ...options, moduleWorkspaceGrants }, config, accounts),
		).toThrow(without);
		// A guest application has no workspace roles either.
		expect(() =>
			createGuestServices(
				{ ...options, moduleWorkspaceGrants },
				{ ...config, users: false, token: false, guards: [] },
			),
		).toThrow(without);
	}

	for (const [ability, moduleWorkspaceGrants] of [
		['workspace:manage', { admin: ['workspace:manage'], owner: ['workspace:manage'] }],
		['tickets:list', { admin: [], owner: ['tickets:list'] }],
	] as const) {
		expect(() =>
			createAccountServices(
				{ ...options, moduleWorkspaceGrants },
				{ ...config, workspaceGrants },
				workspaceAccounts,
			),
		).toThrow(`Ability "${ability}" is granted by a module and already by the application`);
	}
});

test('module platform admin grants are refused with workspace roles and kept without them', () => {
	const { accounts } = fixture();

	const workspaceGrants = { owner: ['workspace:manage'], admin: ['workspace:manage'], member: [] };

	const moduleAdminGrants = [
		{ module: 'notes', abilities: [] },
		{ module: 'tickets', abilities: ['tickets:purge', 'tickets:export'] },
		{ module: 'billing', abilities: ['billing:refund'] },
	];

	// With workspace roles, a request carries a workspace role's grants: the first module whose
	// admin grant would reach no one is named, with what to declare instead.
	expect(() =>
		createAccountServices(
			{ ...options, moduleAdminGrants },
			{ ...config, workspaceGrants },
			accounts,
		),
	).toThrow(
		'Module "tickets" grants "tickets:purge", "tickets:export" to the platform admin role, but the application uses workspace roles (tenancy "rls"), so no workspace request carries them. Declare them under abilities.workspace.admin (workspace administrators and owners) or abilities.workspace.owner (owners only).',
	);

	// Row-level security has workspace roles whether or not the configuration adds abilities.
	expect(() => createAccountServices({ ...options, moduleAdminGrants }, config, accounts)).toThrow(
		'to the platform admin role',
	);

	// Without tenancy the platform admin role takes effect, so the grant is kept.
	const platform = createAccountServices(
		{ ...options, moduleAdminGrants },
		config,
		fixture(false).accounts,
	);

	expect(platform.workspace).toBeUndefined();

	// Modules without admin grants, and a guest application, compose as before.
	for (const none of [[], [{ module: 'notes', abilities: [] }]]) {
		expect(
			createAccountServices(
				{ ...options, moduleAdminGrants: none },
				{ ...config, workspaceGrants },
				accounts,
			).workspace.abilities('admin'),
		).toEqual(['read', 'workspace:manage']);
	}

	expect(() =>
		createGuestServices(
			{ ...options, moduleAdminGrants },
			{ ...config, users: false, token: false, guards: [] },
		),
	).not.toThrow();
});

test('only built-in credential-free single-workspace requests skip the metadata invocation', async () => {
	const { ports, accounts } = fixture(false);

	const builtIn = createAccountServices(options, config, accounts);

	const guest = createGuestServices(options, { ...config, users: false, token: false, guards: [] });

	const phases: string[] = [];

	const invoke: PersistenceInvocation = async (envelope, work) => {
		const phase = envelope.metadata?.phase;

		phases.push(String(phase));

		return phase === 'business'
			? withPolicyPersistence({ unsafe: async () => [] }, work, { envelope })
			: work(ports);
	};

	const make = (metadata: MetadataFactory, tenancy: 'none' | 'rls' = 'none') =>
		createHttpPersistence(invoke, {
			tenancy,
			production: false,
			allowTenantDevHeaders: false,
			metadata,
		});

	const request = (headers?: Record<string, string>) =>
		new Request('https://app.test/', { headers });

	const handle = openingRoute(async (_request, context) => {
		expect(context.established.auth.user).toBeNull();

		return Response.json({ ok: true });
	});

	for (const metadata of [builtIn.metadata, guest.metadata]) {
		phases.length = 0;
		expect((await make(metadata)(request(), handle)).status).toBe(200);
		expect(phases).toEqual(['business']);
		phases.length = 0;
		const refused = await make(metadata)(
			request(),
			handle,
			undefined,
			false,
			undefined,
			async () => new Response(null, { status: 401 }),
		);

		expect(refused.status).toBe(401);
		expect(phases).toEqual(['metadata']);
		for (const header of ['cookie', 'authorization', 'x-authenticated-user-id']) {
			phases.length = 0;
			await make(metadata)(request({ [header]: 'invalid' }), handle).catch(() => {});
			expect(phases[0]).toBe('metadata');
		}
	}

	phases.length = 0;
	await make((ports) => guest.metadata(ports))(request(), handle);
	expect(phases).toEqual(['metadata', 'business']);
	phases.length = 0;
	await make(guest.metadata, 'rls')(request(), handle).catch(() => {});
	expect(phases[0]).toBe('metadata');
	phases.length = 0;
	await expect(make(guest.metadata)(request(), handle, undefined, true)).rejects.toThrow('SCIM');
	expect(phases).toEqual(['metadata']);
});

test('account provider preserves the selected credentials and creates fresh app-owned services', () => {
	const { accounts } = fixture(false);

	const provider = accountProvider(accounts, config);

	expect(provider.session).toBe(false);
	expect(provider.signedUrls).toBe(true);
	expect(provider.accounts).toBe(accounts);
	const first = provider.create(options);

	expect(first.config.tokenEnabled).toBe(true);
	expect(first.config.sessionEnabled).toBe(false);
	expect(provider.create(options)).not.toBe(first);
	expect(
		accountProvider(accounts, { ...config, cookie: true, guards: ['api', 'session'] }).session,
	).toBe(true);
});

test('caller mutation cannot change the auth provider guard or grant lists', () => {
	const { accounts } = fixture();

	const guards: Array<'api' | 'session'> = ['api'];

	const grants = { owner: ['owner:read'], admin: ['admin:read'], member: ['member:read'] };

	const provider = accountProvider(accounts, { ...config, guards, workspaceGrants: grants });

	guards.push('session');
	grants.member.push('extra:write');
	grants.admin.length = 0;
	const services = provider.create(options);

	expect(provider.session).toBe(false);
	expect(services.workspace.abilities('member')).toEqual(['read', 'member:read']);
	expect(services.workspace.abilities('admin')).toContain('admin:read');
	expect(services.workspace.credentialCeiling()).not.toContain('extra:write');
});

test('mutating the original guard list cannot remove the configured bearer mechanism', async () => {
	const { accounts, ports } = fixture(false);

	const guards: Array<'api' | 'session'> = ['api'];

	const provider = accountProvider(accounts, { ...config, guards });

	guards.length = 0;
	const request = new Request('https://app.example.test/', {
		headers: { authorization: 'Bearer opaque' },
	});

	expect((await provider.create(options).metadata(ports).authenticate(request)).user?.id).toBe(7);
});

test('a request with no selected SAML connection gets no provider', () => {
	const { accounts } = fixture(false);

	const services = createAccountServices(
		{
			...options,
			environment: {
				...options.environment,
				SAML_IDP_SSO_URL: 'https://idp.example.test/sso',
				SAML_IDP_CERT: 'certificate-text',
				SAML_SP_ENTITY_ID: 'https://app.example.test/saml',
				SAML_ACS_URL: 'https://app.example.test/auth/saml/acs',
				SAML_IDP_ISSUER: 'https://idp.example.test',
			},
		},
		{
			...config,
			cookie: true,
			guards: ['session', 'api'],
			saml: true,
			enterpriseConnection: () => undefined,
		},
		accounts,
	);

	const ports = { established: { tenant: { id: 1 } } } as never;

	expect(services.saml(new Request('http://localhost/auth/saml'), ports)).toBeUndefined();
});

test('an account model with a cast on password is refused at definition', () => {
	const define = (casts: Record<string, string>) =>
		defineAccountDirectory({
			model: Object.assign(class User {}, { $casts: casts }) as never,
			oneTimeTokenModel: class AuthOneTimeToken {} as never,
			rls: false,
		});

	expect(() => define({ password: 'hashed' })).toThrow(
		'The framework hashes account passwords; remove the cast on password.',
	);
	expect(() => define({ email_verified_at: 'datetime' })).not.toThrow();
});
