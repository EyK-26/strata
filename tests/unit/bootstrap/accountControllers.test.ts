import { expect, spyOn, test } from 'bun:test';

import { AccountApiController } from '@getstrata/bootstrap/auth/accountApiController';
import { AccountWebController } from '@getstrata/bootstrap/auth/accountWebController';
import * as parsers from '@getstrata/bootstrap/auth/accountWorkflows';
import type { AccountFlows } from '@getstrata/bootstrap/auth/accounts';
import { createAuthRuntimeConfig } from '@getstrata/bootstrap/auth/runtimeConfig';
import type {
	BusinessRequestPorts,
	BusinessRouteHandler,
} from '@getstrata/bootstrap/persistenceContracts';
import type { AuthUser, CredentialSource } from '@getstrata/core/auth/authContext';
import { runWithEstablishedAuth } from '@getstrata/core/auth/authReader';
import { ConflictError, UnauthorizedError } from '@getstrata/core/errors/http';
import { temporarySignedUrl } from '@getstrata/core/http/signedUrl';
import type { NamespacedViewRenderer } from '@getstrata/core/view';

import { authControllerPorts } from '../../helpers/authControllerPorts.ts';

const credentials = {
	name: 'Account',
	email: 'account@example.test',
	password: 'testing-password',
};

const verificationSecret = 'test-account-controller-signature-secret';

const csrf = { cookieName: 'csrf', secret: 'controller-csrf-test-secret', production: false };

const revokedCookie = 'session=; Max-Age=0';

const sessionCookie = 'session=test-session';

const response = new Response('Retry later', { status: 429 });

const refused = { status: 'refused', response } as const;

const user: AuthUser = {
	id: 8,
	authVersion: 1,
	isActive: true,
	mfaEnabled: true,
	emailVerifiedAt: '2026-01-01',
	abilities: ['account:read'],
};

const ports: BusinessRequestPorts = {
	...authControllerPorts,
	established: {
		...authControllerPorts.established,
		workspaceMembershipRole: 'owner',
		memberships: [{ organization_id: 1, role: 'owner' }],
	},
};

function json(body: unknown = credentials, path = '/api/v1/auth/action') {
	return new Request(`https://app.example.test${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
}

function page(path = '/login') {
	return new Request(`https://app.example.test${path}`);
}

function form(fields: Record<string, string> = credentials, path = '/login') {
	return new Request(page(path), { method: 'POST', body: new URLSearchParams(fields) });
}

const view: NamespacedViewRenderer = {
	async render(name, ...[data, options]) {
		return Response.json({ name, data }, { status: options?.status ?? 200 });
	},
};

function fixture(
	workflows: Partial<AccountFlows> = {},
	features: {
		cookie?: boolean;
		registration?: boolean;
		required?: boolean;
		providerAvailable?: boolean;
	} = {},
) {
	const config = {
		...createAuthRuntimeConfig(
			{
				environment: { TOKEN_HASH_PEPPER: 'fixture-token-pepper-at-least-32-characters' },
				production: false,
				jwtSecret: '',
				signatureSecret: verificationSecret,
			},
			{ users: true, token: true, jwt: false, cookie: false, signedUrls: true },
		),
		registrationEnabled: features.registration ?? true,
		enterpriseSsoRequired: () => features.required ?? false,
		enterpriseLoginAllowed: () => features.providerAvailable ?? true,
		oauthEnabled: true,
		github: {
			clientId: 'client',
			clientSecret: 'provider',
			redirectUri: '',
			production: false,
			userAgent: 'test',
		},
	};

	const csrfRotations: Array<Response | (() => Promise<Response>)> = [];

	function rotateBrowserCsrf(output: Response): Response;
	function rotateBrowserCsrf(output: () => Promise<Response>): Promise<Response>;
	function rotateBrowserCsrf(output: Response | (() => Promise<Response>)) {
		csrfRotations.push(output);

		if (typeof output === 'function') {
			return output();
		}

		output.headers.append('set-cookie', 'csrf=rotated');

		return output;
	}

	const accountServices = {
		config,
		csrf: features.cookie ? csrf : undefined,
		accounts: {
			directory: () => ({
				findByIdOrThrow: async (id: number) => ({
					id,
					email: credentials.email,
					role: 'member',
					is_active: true,
					auth_version: 1,
				}),
			}),
		},
		flash: { secret: verificationSecret, cookieName: 'flash', production: false },
		workflows: {
			signOut: async () => revokedCookie,
			signOutBrowser: async (_ports, _request, location) =>
				new Response(null, { status: 302, headers: { location, 'set-cookie': revokedCookie } }),
			beginMfaEnrollment: async () => ({
				mfaEnabled: false,
				recoveryCodesRemaining: 0,
				secret: 'fixture',
				otpauth: 'fixture',
				proof: 'fixture',
			}),
			rotateBrowserCsrf,
			...workflows,
		} as AccountFlows,
	};

	return {
		api: new AccountApiController(
			accountServices,
			features.cookie
				? { browserLinks: true, workspaceProfile: true, emailVerification: true }
				: {},
		),
		web: new AccountWebController(
			accountServices,
			view,
			features.cookie ? { emailVerification: true, github: true, oidc: true, saml: true } : {},
		),
		csrfRotations,
	};
}

async function invoke(
	action: BusinessRouteHandler,
	request: Request,
	credentialSource: CredentialSource = 'session',
	principal: AuthUser | null = user,
	requestPorts = ports,
) {
	return runWithEstablishedAuth(request, { user: principal, credentialSource }, () =>
		action(request, requestPorts),
	);
}

function outcome<M extends keyof AccountFlows>(value: Awaited<ReturnType<AccountFlows[M]>>) {
	return () => new Promise<Awaited<ReturnType<AccountFlows[M]>>>((resolve) => resolve(value));
}

test('API cookie and token sign-in translate their own credentials and preserve admission refusals', async () => {
	for (const [result, status] of [
		[refused, 429],
		[{ status: 'denied', error: 'invalid_credentials' }, 422],
		[{ status: 'denied', error: 'mfa_required' }, 401],
		[{ status: 'signed-in', setCookie: sessionCookie }, 200],
	] as const) {
		const { api, csrfRotations } = fixture({ signIn: outcome<'signIn'>(result) }, { cookie: true });

		const resultResponse = await invoke(api.loginWithCookie, json());

		expect(resultResponse.status).toBe(status);

		if (status === 429) {
			expect(resultResponse).toBe(response);
		}

		expect(resultResponse.headers.getSetCookie()).toEqual(
			status === 200 ? [sessionCookie, 'csrf=rotated'] : [],
		);
		expect(csrfRotations).toHaveLength(status === 200 ? 1 : 0);
	}

	const expiresAt = new Date('2027-01-01');

	for (const [result, status] of [
		[refused, 429],
		[{ status: 'denied', error: 'invalid_credentials' }, 422],
		[{ status: 'membership-required' }, 403],
		[{ status: 'issued', token: 'test-api-token', expiresAt }, 200],
	] as const) {
		const { api, csrfRotations } = fixture({ issueToken: outcome<'issueToken'>(result) });

		const resultResponse = await invoke(api.loginWithToken, json());

		expect(resultResponse.status).toBe(status);
		expect(resultResponse.headers.getSetCookie()).toEqual([]);
		expect(csrfRotations).toEqual([]);

		if (status === 429) {
			expect(resultResponse).toBe(response);
		}

		if (status === 200) {
			expect(await resultResponse.json()).toEqual({
				token: 'test-api-token',
				expires_at: expiresAt.toISOString(),
			});
		}
	}
});

test('API identity exposes only documented account fields and clears the credential selected by the request', async () => {
	let tokenRevocations = 0;

	const { api } = fixture(
		{
			revokeBearerToken: async (_ports, account) => {
				expect(account?.tokenId).toBe(5);
				tokenRevocations++;
			},
		},
		{ cookie: true },
	);

	const profile = await invoke(api.showUser, page());

	expect(await profile.json()).toEqual({
		id: 8,
		name: credentials.email,
		email: credentials.email,
		platformRole: 'member',
		abilities: ['account:read'],
		workspace: { id: 1, slug: 'test', role: 'owner', effectiveRole: 'owner' },
	});
	expect(api.accountProfile.schema).toMatchObject({
		properties: { workspace: { type: 'object' } },
	});
	expect(profile.headers.get('cache-control')).toBe('private, no-store');
	expect((await invoke(api.logoutCookie, page())).headers.getSetCookie()).toEqual([
		revokedCookie,
		'csrf=rotated',
	]);
	expect((await invoke(api.logoutBearer, page())).headers.getSetCookie()).toEqual([
		revokedCookie,
		'csrf=rotated',
	]);
	expect(
		(
			await invoke(api.logoutBearer, page(), 'bearer', { ...user, tokenId: 5 })
		).headers.getSetCookie(),
	).toEqual([]);
	expect(tokenRevocations).toBe(1);
	expect(await (await invoke(api.csrf, page())).json()).toEqual({ token: expect.any(String) });
	const tokenApp = fixture();

	expect(tokenApp.api.accountProfile.schema).not.toMatchObject({ properties: { workspace: {} } });
	expect((await invoke(tokenApp.api.csrf, page())).status).toBe(404);
});

test('API registration hides disabled and SSO-required registrations and issues the correct account links', async () => {
	for (const feature of [{ registration: false }, { required: true }]) {
		expect((await invoke(fixture({}, feature).api.register, json())).status).toBe(404);
	}

	for (const cookie of [true, false]) {
		const verify = cookie ? '/email/verify' : '/api/v1/auth/verify-email';

		const reset = cookie ? '/reset-password' : '/api/v1/auth/reset-password';

		const { api } = fixture(
			{
				register: async (_ports, input, options) => {
					expect(input).toEqual(credentials);
					expect(options?.verificationLink).toBe(cookie ? verify : undefined);

					return { status: 'duplicate' };
				},
				requestPasswordReset: async (_ports, _request, email, options) => {
					expect(email).toBe(credentials.email);
					expect(options.link).toBe(reset);

					return { status: 'accepted' };
				},
				sendVerification: async (_ports, _request, _user, options) => {
					expect(options.link).toBe(verify);

					return { status: 'accepted' };
				},
			},
			{ cookie },
		);

		expect((await invoke(api.register, json())).status).toBe(201);
		expect((await invoke(api.forgotPassword, json())).status).toBe(200);
		expect((await invoke(api.sendVerification, page())).status).toBe(200);
	}

	const { api } = fixture({
		requestPasswordReset: outcome<'requestPasswordReset'>(refused),
		sendVerification: outcome<'sendVerification'>(refused),
	});

	expect(await invoke(api.forgotPassword, json())).toBe(response);
	expect(await invoke(api.sendVerification, page())).toBe(response);
});

test('API verification, reset, and credential change result codes remain distinct', async () => {
	for (const [result, status] of [
		[refused, 429],
		[{ status: 'invalid' }, 403],
		[{ status: 'invalid-password' }, 422],
		[{ status: 'reset' }, 200],
	] as const) {
		const { api } = fixture({
			resetPassword: async (_ports, _request, input) => {
				expect(input).toEqual({ email: credentials.email, password: credentials.password });

				return result;
			},
		});

		expect(
			(await invoke(api.resetPassword, json(credentials, `/reset?email=${credentials.email}`)))
				.status,
		).toBe(status);
	}

	for (const [result, status] of [
		[{ status: 'invalid' }, 403],
		[{ status: 'verified', matchesBrowserSession: false }, 200],
	] as const) {
		expect(
			(
				await invoke(
					fixture({ verifyEmail: outcome<'verifyEmail'>(result) }).api.verifyEmail,
					page(),
				)
			).status,
		).toBe(status);
	}

	for (const [result, status] of [
		[refused, 429],
		[{ status: 'unconfirmed' }, 403],
		[{ status: 'duplicate' }, 409],
		[{ status: 'changed' }, 200],
	] as const) {
		const { api } = fixture({ changeEmail: outcome<'changeEmail'>(result) });

		expect(
			(
				await invoke(
					api.changeEmail,
					json({ email: 'changed@example.test', current_password: credentials.password }),
				)
			).status,
		).toBe(status);
	}

	for (const [result, status] of [
		[refused, 429],
		[{ status: 'unconfirmed' }, 403],
		[{ status: 'changed' }, 200],
	] as const) {
		const { api } = fixture({ changePassword: outcome<'changePassword'>(result) });

		expect(
			(
				await invoke(
					api.changePassword,
					json({ password: 'new-test-password', current_password: credentials.password }),
				)
			).status,
		).toBe(status);
	}
});

test('API credential management distinguishes cookie and API token proof', async () => {
	for (const [result, expected] of [
		[refused, 429],
		[{ status: 'unconfirmed' }, 403],
		[{ status: 'managed', devices: [] }, 200],
	] as const) {
		const { api } = fixture(
			{ manageCredentials: outcome<'manageCredentials'>(result) },
			{ cookie: true },
		);

		expect((await invoke(api.manageCredentials, json({}))).status).toBe(expected);
		expect((await invoke(api.manageCredentials, json({}), 'bearer')).status).toBe(403);
	}

	const { api } = fixture({
		manageCredentials: async (_ports, _request, _user, command) => {
			expect(command).toMatchObject({ password: credentials.password, tokenId: 2 });

			return { status: 'managed', tokens: [] };
		},
	});

	const request = () => json({ password: credentials.password, revoke: 'token:2' });

	expect(
		(await invoke(api.manageCredentials, request(), 'bearer', { ...user, tokenId: 5 })).status,
	).toBe(200);
	expect((await invoke(api.manageCredentials, request(), 'bearer', user)).status).toBe(403);
});

test('JSON account contracts use the request declarations selected by the controller', () => {
	const cookie = fixture({}, { cookie: true }).api.requestContracts;

	const bearer = fixture().api.requestContracts;

	expect(cookie.changeEmail.schema).toMatchObject({
		allOf: [
			{ required: ['current_password', 'email'] },
			{ properties: { email: { format: 'email' } } },
		],
	});
	expect(bearer.changePassword.schema).toMatchObject({
		required: ['current_password', 'password'],
		properties: {
			current_password: { minLength: 1, maxLength: 1024 },
			password: {
				minLength: 8,
				maxLength: 256,
				description: expect.stringContaining('256 UTF-8 bytes'),
			},
		},
	});
	expect(cookie.credentials.schema).not.toHaveProperty('required');
	expect(bearer.credentials.schema).toMatchObject({ required: ['password'] });
	expect(cookie.enrollMfa.schema).toMatchObject({ required: ['secret', 'proof', 'code'] });
	expect(bearer.enrollMfa.schema).toMatchObject({
		required: ['secret', 'proof', 'code', 'password'],
	});
	expect(cookie.manageMfa.schema).toMatchObject({
		allOf: [
			{ required: ['action', 'code'] },
			{ properties: { action: { enum: ['regenerate', 'disable'] } } },
		],
	});
	expect(bearer.manageMfa.schema).toMatchObject({
		allOf: [{ required: ['action', 'code', 'password'] }, expect.any(Object)],
	});
});

test('JSON account actions preserve exact password proofs and normalize other form fields', async () => {
	const password = ' 📦 ';

	const nextPassword = ' e\u0301📦📦📦📦 ';

	const { api, web } = fixture({
		confirmPassword: async (_ports, _request, _user, proof) => {
			expect(proof).toBe(password);

			return { status: 'confirmed', setCookie: 'confirm=valid' };
		},
		changePassword: async (_ports, _request, _user, input) => {
			expect(input).toEqual({ currentPassword: password, newPassword: nextPassword });

			return { status: 'changed' };
		},
		changeEmail: async (_ports, _request, _user, input) => {
			expect(input).toMatchObject({ currentPassword: password, newEmail: credentials.email });

			return { status: 'changed' };
		},
		enrollMfa: async (_ports, _request, _user, input) => {
			expect(input).toEqual({ password, secret: 'secret', proof: 'proof', code: '123456' });

			return { status: 'invalid-code', otpauth: '' };
		},
		manageMfa: async (_ports, _request, _user, input) => {
			expect(input).toEqual({ password, action: 'regenerate', code: '123456' });

			return { status: 'invalid-code' };
		},
	});

	expect((await invoke(api.confirmPassword, json({ password }))).status).toBe(200);
	expect((await invoke(web.confirmPassword, form({ password }))).status).toBe(302);
	expect(
		(await invoke(api.changePassword, json({ current_password: password, password: nextPassword })))
			.status,
	).toBe(200);
	expect(
		(
			await invoke(
				api.changeEmail,
				json({ current_password: password, email: ` ${credentials.email} ` }),
			)
		).status,
	).toBe(200);
	expect(
		(
			await invoke(
				api.enrollMfa,
				json({ password, secret: ' secret ', proof: ' proof ', code: ' 123456 ' }),
			)
		).status,
	).toBe(422);
	expect(
		(await invoke(api.manageMfa, json({ password, action: ' regenerate ', code: ' 123456 ' })))
			.status,
	).toBe(422);
});

test('API MFA actions preserve proofs, denial statuses, recovery codes and credential rotation', async () => {
	const request = () =>
		json({
			password: credentials.password,
			secret: 'secret',
			proof: 'proof',
			code: '123456',
			action: 'regenerate',
		});

	for (const [result, status] of [
		[refused, 429],
		[{ status: 'incorrect' }, 422],
		[{ status: 'confirmed', setCookie: 'confirm=valid' }, 200],
	] as const) {
		const { api } = fixture({ confirmPassword: outcome<'confirmPassword'>(result) });

		const resultResponse = await invoke(api.confirmPassword, request());

		expect(resultResponse.status).toBe(status);

		if (status === 200) {
			expect(resultResponse.headers.get('set-cookie')).toBe('confirm=valid');
		}
	}

	await expect(
		invoke(
			fixture({ confirmPassword: outcome<'confirmPassword'>({ status: 'changed' }) }).api
				.confirmPassword,
			request(),
		),
	).rejects.toBeInstanceOf(ConflictError);
	expect(await (await invoke(fixture().api.showMfaSetup, page())).json()).toMatchObject({
		proof: 'fixture',
		mfaEnabled: false,
	});
	for (const [result, status] of [
		[refused, 429],
		[{ status: 'unconfirmed' }, 403],
		[{ status: 'already-enrolled' }, 409],
		[{ status: 'invalid-code', otpauth: '' }, 422],
		[
			{
				status: 'enrolled',
				recoveryCodes: ['test-recovery'],
				otpauth: '',
				setCookie: sessionCookie,
				token: 'new-token',
				expiresAt: new Date('2027-01-01'),
			},
			200,
		],
	] as const) {
		for (const cookie of [true, false]) {
			const { api } = fixture(
				{
					enrollMfa: async (_p, _r, _u, input) => {
						expect(input.password).toBe(cookie ? undefined : credentials.password);

						if (result.status === 'enrolled' && cookie) {
							return {
								status: 'enrolled',
								otpauth: result.otpauth,
								recoveryCodes: result.recoveryCodes,
								setCookie: sessionCookie,
							};
						}

						return result;
					},
				},
				{ cookie },
			);

			const resultResponse = await invoke(api.enrollMfa, request());

			expect(resultResponse.status).toBe(status);

			if (status === 200) {
				expect(resultResponse.headers.getSetCookie()).toEqual([sessionCookie, 'csrf=rotated']);
			}
		}
	}

	for (const [result, status] of [
		[refused, 429],
		[{ status: 'unconfirmed' }, 423],
		[{ status: 'invalid-code' }, 422],
		[{ status: 'required' }, 403],
		[{ status: 'changed', recoveryCodes: ['test-code'] }, 200],
	] as const) {
		const { api } = fixture({
			manageMfa: async () =>
				result.status === 'changed'
					? { ...result, recoveryCodes: [...result.recoveryCodes] }
					: result,
		});

		expect((await invoke(api.manageMfa, request())).status).toBe(status);
	}

	expect(
		(
			await invoke(
				fixture().api.manageMfa,
				json({ password: credentials.password, code: '123456', action: 'other' }),
			)
		).status,
	).toBe(422);
});

test('workspace account actions map successful and missing changes', async () => {
	for (const changed of [true, false]) {
		const db = {
			afterCommit() {},
			execute: async ({ text }: { text: string }) =>
				text.startsWith('SELECT') ? [{ role: 'owner' }] : changed ? [{ user_id: 9 }] : [],
		} as unknown as BusinessRequestPorts['database'];

		const { api } = fixture({ acceptWorkspaceInvitation: async () => changed });

		expect(
			(
				await invoke(
					api.changeWorkspaceMember,
					json({ action: 'invite', userId: 9 }),
					'session',
					user,
					{ ...ports, database: db },
				)
			).status,
		).toBe(changed ? 200 : 404);
		expect((await invoke(api.acceptWorkspaceInvitation, page())).status).toBe(changed ? 200 : 404);
	}
});

test('required SSO on a host without a matching provider gives guidance and no local fallback', async () => {
	const { web } = fixture({}, { cookie: true, required: true, providerAvailable: false });

	const result = await invoke(web.showLogin, page('/login'), 'guest', null);

	expect(result.status).toBe(403);
	expect(await result.json()).toMatchObject({
		name: 'login',
		data: {
			enterpriseSsoRequired: true,
			oidcLogin: false,
			samlLogin: false,
			githubLogin: false,
			errors: { form: expect.stringContaining('workspace sign-in URL') },
		},
	});

	const optional = fixture({}, { cookie: true, providerAvailable: false });

	const local = await invoke(optional.web.showLogin, page('/login'), 'guest', null);

	expect(local.status).toBe(200);
	expect(await local.json()).toMatchObject({ data: { enterpriseSsoRequired: false, errors: {} } });
});

test('browser login presents the selected providers and preserves denied, throttled and challenge outcomes', async () => {
	const anonymous = await invoke(
		fixture({}, { cookie: true }).web.showLogin,
		page(),
		'guest',
		null,
	);

	expect(await anonymous.json()).toMatchObject({
		name: 'login',
		data: { enterpriseSsoRequired: false, githubLogin: true, errors: {} },
	});

	const challenge = new Response(null, { status: 302, headers: { location: '/login/mfa' } });

	const { web } = fixture(
		{ signInBrowser: outcome<'signInBrowser'>({ status: 'challenge', response: challenge }) },
		{ cookie: true, required: true },
	);

	const login = await invoke(web.showLogin, page('/login?sso_error=1'), 'guest', null);

	expect(await login.json()).toMatchObject({
		name: 'login',
		data: {
			enterpriseSsoRequired: true,
			githubLogin: false,
			oidcLogin: true,
			samlLogin: true,
			errors: { form: expect.any(String) },
		},
	});
	expect((await invoke(web.login, form({ email: 'invalid' }))).status).toBe(422);
	expect(await invoke(web.login, form())).toBe(challenge);
	expect(
		await invoke(fixture({ signInBrowser: outcome<'signInBrowser'>(refused) }).web.login, form()),
	).toBe(response);
	const denied = await invoke(
		fixture({ signInBrowser: outcome<'signInBrowser'>({ status: 'denied' }) }).web.login,
		form(),
	);

	expect(await denied.json()).toMatchObject({
		name: 'login',
		data: { email: credentials.email, errors: { email: expect.any(String) } },
	});
});

test('browser forms propagate implementation errors to the application error handler', async () => {
	const error = new Error('test parser failure');

	const parse = spyOn(parsers, 'parseLoginCredentials').mockImplementationOnce(() => {
		throw error;
	});

	try {
		await expect(invoke(fixture().web.login, form())).rejects.toBe(error);
	} finally {
		parse.mockRestore();
	}
});

test('browser enrollment registration and password reset use neutral flash messages and preserve safe form data', async () => {
	for (const features of [{ registration: false }, { required: true }]) {
		const { web } = fixture({}, features);

		expect((await invoke(web.showRegistration, page('/register'))).status).toBe(404);
		expect((await invoke(web.register, form())).status).toBe(404);
	}

	const { web } = fixture(
		{
			register: async (_ports, inputs, emailOptions) => {
				expect(inputs).toEqual(credentials);
				expect(emailOptions).toEqual({ verificationLink: '/email/verify' });

				return { status: 'duplicate' };
			},
			requestPasswordReset: async (_ports, _request, email, options) => {
				expect(email).toBe(credentials.email);
				expect(options.link).toBe('/reset-password');

				return { status: 'accepted' };
			},
		},
		{ cookie: true },
	);

	expect(await (await invoke(web.showRegistration, page('/register'))).json()).toMatchObject({
		name: 'register',
		data: { passwordHelp: expect.stringContaining('256 UTF-8 bytes') },
	});
	expect((await invoke(web.register, form({ ...credentials, password: 'too' }))).status).toBe(422);
	const registered = await invoke(web.register, form());

	expect(registered.headers.get('location')).toBe('/login');
	expect(registered.headers.get('set-cookie')).toContain('flash=');
	expect((await invoke(web.registrationThrottled, page('/register'))).status).toBe(429);
	expect(
		await (await invoke(web.showForgotPassword, page('/forgot-password'))).json(),
	).toMatchObject({ name: 'forgot-password' });
	expect((await invoke(web.forgotPassword, form({ email: 'invalid' }))).status).toBe(422);
	expect((await invoke(web.forgotPassword, form())).headers.get('location')).toBe(
		'/forgot-password',
	);
	expect(
		await invoke(
			fixture({ requestPasswordReset: outcome<'requestPasswordReset'>(refused) }).web
				.forgotPassword,
			form(),
		),
	).toBe(response);

	const action = `/reset-password?email=${credentials.email}&token=test-token`;

	expect(await (await invoke(web.showResetPassword, page(action))).json()).toMatchObject({
		name: 'reset-password',
		data: {
			action,
			email: credentials.email,
			passwordHelp: expect.stringContaining('256 UTF-8 bytes'),
		},
	});
	for (const [result, status] of [
		[refused, 429],
		[{ status: 'invalid' }, 403],
		[{ status: 'invalid-password' }, 422],
		[{ status: 'reset' }, 302],
	] as const) {
		const { web } = fixture({ resetPassword: outcome<'resetPassword'>(result) });

		const answer = await invoke(web.resetPassword, form(credentials, action));

		expect(answer.status).toBe(status);

		if (status === 302) {
			expect(answer.headers.get('location')).toBe('/login');
		}

		if (status === 403 || status === 422) {
			expect(await answer.json()).toMatchObject({
				name: 'reset-password',
				data: { action, password: '' },
			});
		}
	}
});

test('browser email verification validates signed links and signs out only browser sessions', async () => {
	expect(
		await (await invoke(fixture().web.verifyEmail, page('/email/verify'))).json(),
	).toMatchObject({ name: 'verify-email' });
	const signed = temporarySignedUrl(
		'/email/verify',
		60,
		{ token: 'test-token' },
		verificationSecret,
	);

	for (const [result, location] of [
		[{ status: 'invalid' }, '/login'],
		[{ status: 'verified', matchesBrowserSession: false }, '/login'],
		[{ status: 'verified', matchesBrowserSession: true }, '/'],
	] as const) {
		const { web } = fixture({ verifyEmail: outcome<'verifyEmail'>(result) });

		const answer = await invoke(web.verifyEmail, page(signed));

		expect(answer.headers.get('location')).toBe(location);
		expect(answer.headers.get('set-cookie')).toContain('flash=');
	}

	const { web } = fixture({
		sendVerification: outcome<'sendVerification'>({ status: 'accepted' }),
	});

	expect((await invoke(web.sendVerification, page())).headers.get('location')).toBe(
		'/email/verify',
	);
	expect(
		await invoke(
			fixture({ sendVerification: outcome<'sendVerification'>(refused) }).web.sendVerification,
			page(),
		),
	).toBe(response);
	await expect(invoke(web.logout, page('/logout'), 'bearer')).rejects.toBeInstanceOf(
		UnauthorizedError,
	);
	expect((await invoke(web.logout, page('/logout'))).headers.get('set-cookie')).toBe(revokedCookie);
});

test('browser MFA views follow the active challenge, password confirmation, and enrollment state', async () => {
	for (const pending of [true, false]) {
		const { web } = fixture({ hasPendingMfa: async () => pending });

		const challenge = await invoke(web.showMfaChallenge, page('/login/mfa'));

		if (pending) {
			expect(await challenge.json()).toMatchObject({ name: 'mfa-challenge' });
		} else {
			expect(challenge.headers.get('location')).toBe('/login');
		}
	}

	const request = () =>
		form({ ...credentials, code: '123456' }, '/confirm-password?redirect=//other.example.test');

	expect(
		await (
			await invoke(
				fixture({
					completeMfaChallenge: outcome<'completeMfaChallenge'>({ status: 'invalid-code' }),
				}).web.completeMfaChallenge,
				request(),
			)
		).json(),
	).toMatchObject({ name: 'mfa-challenge', data: { errors: { code: expect.any(String) } } });
	expect(
		await invoke(
			fixture({ completeMfaChallenge: outcome<'completeMfaChallenge'>(refused) }).web
				.completeMfaChallenge,
			request(),
		),
	).toBe(response);
	const { web } = fixture();

	expect(await (await invoke(web.showPasswordConfirmation, page())).json()).toMatchObject({
		name: 'confirm-password',
	});
	expect(await (await invoke(web.showMfaSetup, page())).json()).toMatchObject({
		name: 'mfa-setup',
		data: { proof: 'fixture' },
	});
	expect(
		(await invoke(web.confirmPassword, request(), 'guest', null)).headers.get('location'),
	).toBe('/login');
	expect((await invoke(web.enrollMfa, request(), 'guest', null)).headers.get('location')).toBe(
		'/login',
	);
	for (const [result, status] of [
		[refused, 429],
		[{ status: 'changed' }, 302],
		[{ status: 'incorrect' }, 200],
		[{ status: 'confirmed', setCookie: 'confirm=valid' }, 302],
	] as const) {
		const answer = await invoke(
			fixture({ confirmPassword: outcome<'confirmPassword'>(result) }).web.confirmPassword,
			request(),
		);

		expect(answer.status).toBe(status);

		if (result.status === 'confirmed') {
			expect(answer.headers.get('location')).toBe('/account/mfa');
			expect(answer.headers.get('set-cookie')).toBe('confirm=valid');
		}
	}

	for (const [result, status] of [
		[refused, 429],
		[{ status: 'unconfirmed' }, 302],
		[{ status: 'already-enrolled' }, 302],
		[{ status: 'invalid-code', otpauth: '' }, 200],
		[
			{
				status: 'enrolled',
				recoveryCodes: ['test-recovery'],
				otpauth: '',
				setCookie: sessionCookie,
			},
			200,
		],
		[{ status: 'enrolled', recoveryCodes: ['test-recovery'], otpauth: '' }, 200],
	] as const) {
		const { web, csrfRotations } = fixture({ enrollMfa: outcome<'enrollMfa'>(result) });

		const answer = await invoke(web.enrollMfa, request());

		expect(answer.status).toBe(status);

		if (result.status === 'enrolled') {
			expect(await answer.json()).toMatchObject({
				name: 'mfa-setup',
				data: { recoveryCodes: ['test-recovery'] },
			});
			expect(csrfRotations).toHaveLength('setCookie' in result ? 1 : 0);
		}
	}
});
