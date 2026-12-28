import { expect, spyOn, test } from 'bun:test';

import { AccountApiController } from '#bootstrap/auth/accountApiController';
import type { createAccountInvitations } from '#bootstrap/auth/accountInvitations';
import type { AccountViews } from '#bootstrap/auth/accountPageController';
import * as parsers from '#bootstrap/auth/accountRequests';
import { AccountWebController } from '#bootstrap/auth/accountWebController';
import type { AccountFlows } from '#bootstrap/auth/accounts';
import { createAuthRuntimeConfig } from '#bootstrap/auth/runtimeConfig';
import { acceptWorkspaceInvite } from '#bootstrap/membershipService';
import type { BusinessRequestPorts, BusinessRouteHandler } from '#bootstrap/persistenceContracts';
import type { AuthUser, CredentialSource } from '#core/auth/authContext';
import { runWithEstablishedAuth } from '#core/auth/authReader';
import { createTokenAbilityChecker } from '#core/auth/tokenAbilityChecker';
import { UnauthorizedError } from '#core/errors/http';
import { pullFlash } from '#core/http/flashSession';
import { createRequireAbilityMiddleware } from '#core/http/requireAbilityMiddleware';
import { createRequireVerifiedMiddleware } from '#core/http/requireVerifiedMiddleware';
import { errorResponse } from '#core/http/response';
import { temporarySignedUrl } from '#core/http/signedUrl';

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

/** A refusal reached before the database is touched. */
const noDatabase = {} as Parameters<typeof acceptWorkspaceInvite>[0];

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
		memberships: [{ workspace_id: 1, role: 'owner' }],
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

/** What a page is given, and what its `useForm` shows. */
const view: AccountViews = {
	async render(name, data, options) {
		const { errors = {}, old = {}, posted } = options?.form ?? {};

		return Response.json(
			{
				name,
				data,
				errors,
				old,
				posted,
				title: (options?.layout as { title: string } | undefined)?.title,
			},
			{ status: options?.status ?? 200 },
		);
	},
};

type AccountInvitations = ReturnType<typeof createAccountInvitations>;

function fixture(
	workflows: Partial<AccountFlows> = {},
	features: {
		cookie?: boolean;
		registration?: boolean;
		required?: boolean;
		providerAvailable?: boolean;
		passwordless?: boolean;
		passkeys?: boolean;
	} = {},
) {
	const config = {
		...createAuthRuntimeConfig(
			{
				environment: { TOKEN_HASH_PEPPER: 'fixture-token-pepper-at-least-32-characters' },
				production: false,
				signatureSecret: verificationSecret,
			},
			{ token: true, cookie: false },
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
			emailIdentifier: (email: string) => `lookup:${email}`,
			directory: () => ({
				findByIdOrThrow: async (id: number) => ({
					id,
					email: credentials.email,
					role: 'member',
					is_active: true,
					auth_version: 1,
					password: features.passwordless ? '' : 'stored-hash',
				}),
			}),
		},
		intendedUrl: { cookieName: 'intended', ttlSeconds: 600, production: false },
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
				setupToken: 'fixture',
			}),
			rotateBrowserCsrf,
			discardMfaProposal: () => 'proposal=; Max-Age=0',
			// Open sign-up and no invitation link, unless a test says otherwise.
			linkedInvitation: async () => undefined,
			registration: async () => (features.required || features.registration === false ? null : {}),
			...workflows,
		} as AccountFlows,
	};

	return {
		api: new AccountApiController(
			accountServices,
			features.cookie ? { browserLinks: true, workspaces: true, emailVerification: true } : {},
		),
		web: new AccountWebController(
			accountServices,
			view,
			features.passkeys
				? { passkeys: true, workspaces: true }
				: features.cookie
					? { emailVerification: true, github: true, oidc: true, saml: true }
					: {},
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
	expect((await invoke(api.logout, page())).headers.getSetCookie()).toEqual([
		revokedCookie,
		'csrf=rotated',
	]);
	expect(
		(await invoke(api.logout, page(), 'bearer', { ...user, tokenId: 5 })).headers.getSetCookie(),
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
				register: async (_ports, _request, input, options) => {
					expect(input).toEqual(credentials);
					expect(options?.verificationLink).toBe(cookie ? verify : undefined);

					return { status: 'accepted' };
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
		[{ status: 'invalid-password', message: 'Use a shorter password.' }, 422],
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
		[{ status: 'other-account' }, 403],
		[{ status: 'verified' }, 200],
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
		[{ status: 'incorrect' }, 422],
		[{ status: 'duplicate' }, 409],
		[{ status: 'pending' }, 200],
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
		[{ status: 'incorrect' }, 422],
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
		[{ status: 'unconfirmed' }, 423],
		[{ status: 'incorrect' }, 422],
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
	expect(cookie.enrollMfa.schema).toMatchObject({ required: ['setupToken', 'code'] });
	expect(bearer.enrollMfa.schema).toMatchObject({
		required: ['setupToken', 'code'],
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
			expect(input).toEqual({ setupToken: 'setup', code: '123456' });

			return { status: 'invalid-setup' };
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
		(await invoke(api.enrollMfa, json({ setupToken: ' setup ', code: ' 123456 ' }))).status,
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
			setupToken: 'setup',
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

	// A client without a browser session receives the proof to send back as a header.
	const expiresAt = new Date('2026-01-01T03:00:00Z');

	const issued = await invoke(
		fixture({
			confirmPassword: outcome<'confirmPassword'>({
				status: 'issued',
				confirmation: 'proof',
				expiresAt,
			}),
		}).api.confirmPassword,
		request(),
		'bearer',
	);

	expect(await issued.json()).toEqual({
		confirmation: 'proof',
		expiresAt: expiresAt.toISOString(),
	});
	expect(issued.headers.get('set-cookie')).toBeNull();
	expect(await (await invoke(fixture().api.showMfaSetup, page())).json()).toMatchObject({
		setupToken: 'fixture',
		mfaEnabled: false,
	});
	const proposal = await invoke(
		fixture({
			beginMfaEnrollment: async () => ({
				mfaEnabled: false,
				recoveryCodesRemaining: 0,
				secret: 'fixture',
				otpauth: 'fixture',
				setupToken: 'fixture',
				setCookie: 'proposal=held',
			}),
		}).api.showMfaSetup,
		page(),
	);

	expect(proposal.headers.getSetCookie()).toContain('proposal=held');
	expect(await proposal.json()).not.toHaveProperty('setCookie');
	for (const [result, status] of [
		[refused, 429],
		[{ status: 'unconfirmed' }, 423],
		[{ status: 'already-enrolled' }, 409],
		[{ status: 'invalid-code' }, 422],
		[{ status: 'invalid-setup' }, 422],
		[
			{
				status: 'enrolled',
				recoveryCodes: ['test-recovery'],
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
					enrollMfa: async () => {
						if (result.status === 'enrolled' && cookie) {
							return {
								status: 'enrolled',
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
		[{ status: 'incorrect' }, 422],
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
		const commands: unknown[] = [];

		const { api } = fixture({
			acceptWorkspaceInvitation: async () => changed,
			changeWorkspaceMembership: async (
				_ports: unknown,
				_actor: unknown,
				command: unknown,
				options: unknown,
			) => {
				commands.push(command);
				// This application has no browser pages to link to.
				expect(options).toStrictEqual({ linkToPage: undefined });

				return changed;
			},
		});

		expect(
			(await invoke(api.changeWorkspaceMember, json({ action: 'resume', userId: 9 }))).status,
		).toBe(changed ? 200 : 404);
		expect((await invoke(api.acceptWorkspaceInvitation, page())).status).toBe(changed ? 200 : 404);
		// An invitation answers 202 whether or not there was anything to mail.
		expect(
			(
				await invoke(
					api.changeWorkspaceMember,
					json({ action: 'invite', email: 'new@example.test' }),
				)
			).status,
		).toBe(202);
		expect(commands).toEqual([
			{ action: 'resume', userId: 9 },
			{ action: 'invite', email: 'new@example.test', role: 'member' },
		]);
	}
});

test('with browser pages an invitation is told where its page is', async () => {
	const told: unknown[] = [];

	const { api } = fixture(
		{
			changeWorkspaceMembership: async (...args: unknown[]) => {
				told.push(args[3]);

				return true;
			},
		},
		{ cookie: true },
	);

	await invoke(api.changeWorkspaceMember, json({ action: 'invite', email: 'new@example.test' }));
	expect(told).toEqual([{ linkToPage: true }]);
});

test('the invitation page offers a signed-out holder of a link sign-up', async () => {
	const link = '/invitation?invitation=1&signature=x';

	const stranger = async (features: { required?: boolean } = {}, registered = false) => {
		const { web } = fixture(
			{
				linkedInvitation: async () => ({ email: 'new@example.test', registered }),
			},
			{ cookie: true, ...features },
		);

		const answer = await invoke(web.showInvitation, page(link), 'session', null);

		// Signing in comes back to the link.
		expect(answer.headers.get('set-cookie')).toContain('%2Finvitation%3F');

		return ((await answer.json()) as { data: unknown }).data;
	};

	const offered = { state: 'signed-out', workspace: 'test', email: 'new@example.test' };

	expect(await stranger()).toEqual({
		...offered,
		registered: false,
		create: '/register?invitation=1&signature=x',
	});
	expect(await stranger({ required: true })).toEqual({ ...offered, registered: false });

	for (const invitation of [undefined, 'closed'] as const) {
		const { web } = fixture({ linkedInvitation: async () => invitation }, { cookie: true });

		const answer = await invoke(web.showInvitation, page(link), 'session', null);

		expect(await answer.json()).toMatchObject({
			data: { state: 'signed-out', workspace: 'test' },
		});
	}

	const account = await invoke(
		fixture({ workspaceInvitationState: async () => 'invited' }, { cookie: true }).web
			.showInvitation,
		page('/invitation'),
	);

	expect(await account.json()).toMatchObject({
		data: { state: 'invited', workspace: 'test', emailVerification: true },
	});
	expect(account.headers.get('set-cookie')).toBeNull();
});

test('accepting on the page goes to the app, or back when nothing is left to accept', async () => {
	for (const [accepted, location] of [
		[true, '/'],
		[false, '/invitation'],
	] as const) {
		const { web } = fixture({ acceptWorkspaceInvitation: async () => accepted }, { cookie: true });

		const response = await invoke(web.acceptInvitation, form({}, '/invitation'));

		expect([response.status, response.headers.get('location')]).toEqual([302, location]);
	}
});

test('sign-up through an invitation takes the address of the invitation', async () => {
	const invitation = { email: 'invited@example.test', registered: false };

	const path = '/register?invitation=1&signature=x';

	const typed = { ...credentials, email: 'other@example.test' };

	for (const outcomeOf of [{ status: 'joined', id: 8 }, { status: 'duplicate' }] as const) {
		const { api, web } = fixture(
			{
				registration: async () => ({ invitation }),
				registerInvited: async (_ports, given, input) => {
					expect(given).toBe(invitation);
					expect(input).toMatchObject({ name: credentials.name, password: credentials.password });

					return outcomeOf;
				},
				signInRegistered: async () =>
					new Response(null, { status: 302, headers: { location: '/invitation' } }),
			},
			{ cookie: true },
		);

		const joined = outcomeOf.status === 'joined';

		expect((await invoke(api.register, json(typed, path))).status).toBe(joined ? 201 : 409);
		expect((await invoke(web.register, form(typed, path))).headers.get('location')).toBe(
			joined ? '/' : '/invitation?invitation=1&signature=x',
		);

		const refusedForm = await invoke(web.register, form({ ...typed, password: 'too' }, path));

		expect(await refusedForm.json()).toMatchObject({
			data: { email: invitation.email },
			old: { name: credentials.name, email: invitation.email },
		});
	}

	const { web } = fixture(
		{ registration: async () => ({ invitation: { ...invitation, registered: true } }) },
		{ cookie: true },
	);

	expect((await invoke(web.showRegistration, page(path))).headers.get('location')).toBe(
		'/invitation?invitation=1&signature=x',
	);
});

test('the pending invitations are answered privately', async () => {
	const invitations = [
		{
			id: '1b4e28ba-2fa1-41d2-883f-0016d3cca427',
			email: 'new@example.test',
			role: 'member' as const,
			invitedAt: '2026-01-01T00:00:00.000Z',
			expiresAt: '2026-01-08T00:00:00.000Z',
		},
	];

	const { api } = fixture({
		workspaceInvitations: async () => ({ page: invitations, next: null }),
	});

	const response = await invoke(api.listWorkspaceInvitations, page());

	expect(response.headers.get('cache-control')).toContain('no-store');
	expect(await response.json()).toEqual({ invitations, next: null });
});

test('the sign-in page offers passkeys only on the APP_URL domain', async () => {
	const { web } = fixture({}, { passkeys: true });

	const domain = 'localhost:3000';

	for (const [host, passkeys] of [
		[domain, true],
		[`acme.${domain}`, true],
		['custom.test', false],
	] as const) {
		const shown = await invoke(
			web.showLogin,
			new Request(`http://${host}/login`, { headers: { host } }),
			'guest',
			null,
		);

		expect(await shown.json(), host).toMatchObject({ data: { passkeys } });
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
			providers: [],
		},
		errors: { form: [expect.stringContaining('workspace sign-in URL')] },
	});

	const optional = fixture({}, { cookie: true, providerAvailable: false });

	const local = await invoke(optional.web.showLogin, page('/login'), 'guest', null);

	expect(local.status).toBe(200);
	expect(await local.json()).toMatchObject({
		data: { enterpriseSsoRequired: false },
		errors: {},
	});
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
		data: {
			enterpriseSsoRequired: false,
			providers: [
				{ label: 'Sign in with GitHub', href: '/auth/github' },
				{ label: 'Sign in with OIDC', href: '/auth/oidc' },
				{ label: 'Sign in with SAML', href: '/auth/saml' },
			],
		},
		errors: {},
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
			providers: [
				{ label: 'Sign in with OIDC', href: '/auth/oidc' },
				{ label: 'Sign in with SAML', href: '/auth/saml' },
			],
		},
		errors: { form: [expect.any(String)] },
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

	const refusedLogin = (await denied.json()) as { old: unknown };

	expect(refusedLogin).toMatchObject({
		name: 'login',
		errors: { email: [expect.any(String)] },
		posted: { verb: 'POST', action: '/login' },
	});
	// Never the password that was typed.
	expect(refusedLogin.old).toEqual({ email: credentials.email });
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

		await expect(invoke(web.showRegistration, page('/register'))).rejects.toMatchObject({
			status: 404,
		});
		await expect(invoke(web.register, form())).rejects.toMatchObject({ status: 404 });
	}

	const { web } = fixture(
		{
			register: async (_ports, _request, inputs, emailOptions) => {
				expect(inputs).toEqual(credentials);
				expect(emailOptions).toEqual({ verificationLink: '/email/verify' });

				return { status: 'accepted' };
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
		data: {},
	});
	const retry = await invoke(web.register, form({ ...credentials, password: 'too' }));

	expect(retry.status).toBe(422);
	expect(await retry.json()).toMatchObject({
		old: { name: credentials.name, email: credentials.email },
	});
	const registered = await invoke(web.register, form());

	expect(registered.headers.get('location')).toBe('/login');
	expect(
		pullFlash(
			new Request('http://app.test', {
				headers: { cookie: registered.headers.get('set-cookie')?.split(';')[0] ?? '' },
			}),
			{ secret: verificationSecret, cookieName: 'flash', production: false },
		)?.message,
	).toBe('If that email is available, we sent it a link to verify it.');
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
	});
	for (const [result, status] of [
		[refused, 429],
		[{ status: 'invalid' }, 403],
		[{ status: 'invalid-password', message: 'Use a shorter password.' }, 422],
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
				posted: { verb: 'POST', action },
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

	const intended = (path: string) => ({
		headers: { cookie: `intended=${encodeURIComponent(path)}` },
	});

	const changed = await invoke(
		fixture({ verifyEmail: outcome<'verifyEmail'>({ status: 'changed' }) }).web.verifyEmail,
		page(signed),
	);

	expect(changed.headers.get('location')).toBe('/login');
	expect(
		pullFlash(
			new Request('http://app.test', {
				headers: {
					cookie: changed.headers.getSetCookie().find((value) => value.startsWith('flash=')) ?? '',
				},
			}),
			{ secret: verificationSecret, cookieName: 'flash', production: false },
		)?.message,
	).toBe('Your email is changed. Sign in with it.');

	for (const [result, headers, location] of [
		[{ status: 'invalid' }, {}, '/email/verify'],
		[{ status: 'verified' }, {}, '/'],
		[{ status: 'verified' }, intended('/projects'), '/projects'],
	] as const) {
		const { web } = fixture({ verifyEmail: outcome<'verifyEmail'>(result) });

		const answer = await invoke(web.verifyEmail, new Request(page(signed), headers));

		expect(answer.headers.get('location')).toBe(location);
		expect(answer.headers.get('set-cookie')).toContain('flash=');
	}

	const refusedLink = await invoke(
		fixture({ verifyEmail: outcome<'verifyEmail'>({ status: 'other-account' }) }).web.verifyEmail,
		page(signed),
	);

	expect(refusedLink.status).toBe(403);
	expect(await refusedLink.json()).toMatchObject({ data: { otherAccount: true } });
	// Signing in next comes back to the link.
	expect(refusedLink.headers.get('set-cookie')).toContain('%2Femail%2Fverify%3F');

	const signedOut = await invoke(
		fixture().web.logout,
		new Request(page('/logout'), intended('/projects')),
	);

	// The page that waits is shown again, or asks to sign in first.
	expect(signedOut.headers.get('location')).toBe('/projects');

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
	).toMatchObject({ name: 'mfa-challenge', errors: { code: [expect.any(String)] } });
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
		data: { setupToken: 'fixture' },
	});
	expect(
		(await invoke(web.confirmPassword, request(), 'guest', null)).headers.get('location'),
	).toBe('/login');
	expect((await invoke(web.enrollMfa, request(), 'guest', null)).headers.get('location')).toBe(
		'/login',
	);
	for (const [result, status] of [
		[refused, 429],
		[{ status: 'incorrect' }, 422],
		[{ status: 'confirmed', setCookie: 'confirm=valid' }, 302],
		[{ status: 'issued', confirmation: 'proof', expiresAt: new Date(0) }, 302],
	] as const) {
		const answer = await invoke(
			fixture({ confirmPassword: outcome<'confirmPassword'>(result) }).web.confirmPassword,
			request(),
		);

		expect(answer.status).toBe(status);

		// A page has nowhere to keep a header proof, so its holder signs in instead.
		if (result.status === 'issued') {
			expect(answer.headers.get('location')).toBe('/login');
		}

		if (result.status === 'confirmed') {
			expect(answer.headers.get('location')).toBe('/account/mfa');
			expect(answer.headers.get('set-cookie')).toBe('confirm=valid');
		}
	}

	for (const [result, status] of [
		[refused, 429],
		[{ status: 'unconfirmed' }, 302],
		[{ status: 'already-enrolled' }, 302],
		[{ status: 'invalid-code' }, 422],
		[{ status: 'invalid-setup' }, 422],
		[
			{
				status: 'enrolled',
				recoveryCodes: ['test-recovery'],
				setCookie: sessionCookie,
			},
			200,
		],
		[{ status: 'enrolled', recoveryCodes: ['test-recovery'] }, 200],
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

test('browser MFA pages keep their proposal cookie and answer refused input with 422', async () => {
	const proposals: Array<Request | undefined> = [];

	const { web } = fixture(
		{
			beginMfaEnrollment: async (_ports, _user, request) => {
				proposals.push(request);

				return {
					setCookie: 'proposal=one',
					mfaEnabled: false,
					recoveryCodesRemaining: 0,
					secret: 'fixture',
					otpauth: 'fixture',
					setupToken: 'fixture',
				};
			},
			enrollMfa: async (_ports, _request, _user, input) => ({
				status: input.setupToken === 'fixture' ? 'invalid-code' : 'invalid-setup',
			}),
			confirmPassword: outcome<'confirmPassword'>({ status: 'incorrect' }),
			completeMfaChallenge: outcome<'completeMfaChallenge'>({ status: 'invalid-code' }),
		},
		{ cookie: true },
	);

	const setupPage = page('/account/mfa');

	const shown = await invoke(web.showMfaSetup, setupPage);

	expect(shown.status).toBe(200);
	expect(shown.headers.getSetCookie()).toEqual(['proposal=one']);
	expect(await shown.text()).not.toContain('proposal=one');
	expect(proposals).toEqual([setupPage]);

	const wrong = await invoke(
		web.enrollMfa,
		form({ code: '000000', setupToken: 'fixture' }, '/account/mfa'),
	);

	expect(wrong.status).toBe(422);
	expect(await wrong.json()).toMatchObject({
		name: 'mfa-setup',
		data: { secret: 'fixture' },
		errors: { code: ['Could not confirm that code. Check the current code and try again.'] },
	});

	// A lapsed setup says that a new code must be scanned.
	const lapsed = await invoke(
		web.enrollMfa,
		form({ code: '000000', setupToken: 'old' }, '/account/mfa'),
	);

	expect(lapsed.status).toBe(422);
	expect(await lapsed.json()).toMatchObject({
		errors: {
			code: ['This setup expired. Scan the new code below and enter the code it shows.'],
		},
	});

	const cancelled = await invoke(web.enrollMfa, form({ cancel: '1' }, '/account/mfa'));

	expect(cancelled.status).toBe(302);
	expect(cancelled.headers.get('location')).toBe('/');
	expect(cancelled.headers.getSetCookie()).toEqual(['proposal=; Max-Age=0']);

	for (const [action, path] of [
		[web.confirmPassword, '/confirm-password'],
		[web.completeMfaChallenge, '/login/mfa'],
	] as const) {
		expect((await invoke(action, form({ password: 'wrong', code: '1' }, path))).status).toBe(422);
	}
});

test('password confirmation offers an account without a password its provider, never a dead field', async () => {
	for (const passwordless of [true, false]) {
		const { web } = fixture(
			{ confirmPassword: outcome<'confirmPassword'>({ status: 'incorrect' }) },
			{ cookie: true, passwordless },
		);

		for (const [action, request, status] of [
			[web.showPasswordConfirmation, page('/confirm-password'), 200],
			[web.confirmPassword, form({ password: 'guess' }, '/confirm-password'), 422],
		] as const) {
			const response = await invoke(action, request);

			expect(response.status).toBe(status);
			const { data } = (await response.json()) as { data: Record<string, unknown> };

			expect(data.passwordless).toBe(passwordless ? true : undefined);
			expect(data.providers).toEqual(
				passwordless
					? [
							{ label: 'Sign in with GitHub', href: '/auth/github' },
							{ label: 'Sign in with OIDC', href: '/auth/oidc' },
							{ label: 'Sign in with SAML', href: '/auth/saml' },
						]
					: undefined,
			);
		}
	}
});

test('a refused web sign-in re-renders the form with 422', async () => {
	const { web } = fixture(
		{ signInBrowser: outcome<'signInBrowser'>({ status: 'denied' }) },
		{ cookie: true },
	);

	const response = await invoke(web.login, form(credentials, '/login'), 'guest', null);

	expect(response.status).toBe(422);
	expect(await response.json()).toMatchObject({
		name: 'login',
		errors: { email: ['These credentials do not match our records.'] },
	});
});

test('account and ability refusals answer with their status and code', async () => {
	const password = credentials.password;

	const proof = { current_password: password, password: 'another-testing-password' };

	const api = (workflows: Partial<AccountFlows>) => fixture(workflows).api;

	const signIn =
		(error: 'invalid_credentials' | 'account_inactive' | 'mfa_required' | 'mfa_invalid') => () =>
			invoke(
				fixture({ signIn: outcome<'signIn'>({ status: 'denied', error }) }, { cookie: true }).api
					.loginWithCookie,
				json(),
			);

	const manageMfa =
		(status: 'invalid-code' | 'required' | 'incorrect' | 'not-enrolled' | 'unsupported') => () =>
			invoke(
				api({ manageMfa: outcome<'manageMfa'>({ status }) }).manageMfa,
				json({ password, code: '123456', action: 'regenerate' }),
			);

	/** A thrown refusal answers through the boundary every route has. */
	const answered = async (work: () => Promise<unknown>) => {
		try {
			const result = await work();

			return result instanceof Response ? result : new Response(null);
		} catch (error) {
			return errorResponse(error);
		}
	};

	const asking = () => new Request(page('/notes'), { headers: { accept: 'application/json' } });

	const requireAbility = createRequireAbilityMiddleware(createTokenAbilityChecker());

	const unverified = { ...user, emailVerifiedAt: null };

	const next = async () => new Response('admitted');

	const intended = { cookieName: 'intended', ttlSeconds: 60, production: false };

	/** Status, code, the request, and the field a refused proof is said at. */
	const table: ReadonlyArray<readonly [number, string, () => Promise<unknown>, string?]> = [
		[
			403,
			'token_ability_missing',
			() => invoke((request) => requireAbility('notes:write')(request, next), asking(), 'bearer'),
		],
		[
			403,
			'email_unverified',
			() =>
				invoke(
					(request) => createRequireVerifiedMiddleware(undefined, true, intended)(request, next),
					asking(),
					'session',
					unverified,
				),
		],
		[403, 'email_unverified', () => acceptWorkspaceInvite(noDatabase, unverified)],
		[
			403,
			'workspace_membership_required',
			() =>
				invoke(
					api({ issueToken: outcome<'issueToken'>({ status: 'membership-required' }) })
						.loginWithToken,
					json(),
				),
		],
		[
			403,
			'invalid_link',
			() =>
				invoke(
					api({ resetPassword: outcome<'resetPassword'>({ status: 'invalid' }) }).resetPassword,
					json(),
				),
		],
		[
			403,
			'invalid_link',
			() =>
				invoke(
					api({ verifyEmail: outcome<'verifyEmail'>({ status: 'invalid' }) }).verifyEmail,
					page(),
				),
		],
		[422, 'invalid_credentials', signIn('invalid_credentials')],
		[422, 'account_inactive', signIn('account_inactive')],
		[401, 'mfa_required', signIn('mfa_required')],
		[422, 'mfa_invalid', signIn('mfa_invalid')],
		[
			422,
			'invalid_credentials',
			() =>
				invoke(
					api({ changePassword: outcome<'changePassword'>({ status: 'incorrect' }) })
						.changePassword,
					json(proof),
				),
			'current_password',
		],
		[
			422,
			'invalid_credentials',
			() =>
				invoke(
					api({ changeEmail: outcome<'changeEmail'>({ status: 'incorrect' }) }).changeEmail,
					json({ current_password: password, email: credentials.email }),
				),
			'current_password',
		],
		[
			422,
			'invalid_credentials',
			() =>
				invoke(
					api({ confirmPassword: outcome<'confirmPassword'>({ status: 'incorrect' }) })
						.confirmPassword,
					json({ password }),
				),
			'password',
		],
		[
			423,
			'password_confirmation_required',
			() =>
				invoke(
					fixture(
						{ manageCredentials: outcome<'manageCredentials'>({ status: 'unconfirmed' }) },
						{ cookie: true },
					).api.manageCredentials,
					json({ action: 'list' }),
				),
		],
		[
			423,
			'password_confirmation_required',
			() =>
				invoke(
					api({ enrollMfa: outcome<'enrollMfa'>({ status: 'unconfirmed' }) }).enrollMfa,
					json({ setupToken: 'setup', code: '123456' }),
				),
		],
		[
			422,
			'mfa_invalid',
			() =>
				invoke(
					api({ enrollMfa: outcome<'enrollMfa'>({ status: 'invalid-code' }) }).enrollMfa,
					json({ setupToken: 'setup', code: '123456' }),
				),
		],
		[422, 'mfa_invalid', manageMfa('invalid-code')],
		[422, 'invalid_credentials', manageMfa('incorrect'), 'password'],
		[409, 'mfa_not_enabled', manageMfa('not-enrolled')],
		[403, 'credential_not_supported', manageMfa('unsupported')],
		[
			422,
			'invalid_credentials',
			() =>
				invoke(
					fixture(
						{ manageCredentials: outcome<'manageCredentials'>({ status: 'incorrect' }) },
						{ cookie: true },
					).api.manageCredentials,
					json({ password, action: 'list' }),
				),
			'password',
		],
		[
			403,
			'credential_not_supported',
			() => invoke(fixture({}, { cookie: true }).api.manageCredentials, json({}), 'bearer'),
		],
		[
			409,
			'email_taken',
			() =>
				invoke(
					api({ changeEmail: outcome<'changeEmail'>({ status: 'duplicate' }) }).changeEmail,
					json({ current_password: password, email: credentials.email }),
				),
		],
		[
			409,
			'mfa_already_enabled',
			() =>
				invoke(
					api({ enrollMfa: outcome<'enrollMfa'>({ status: 'already-enrolled' }) }).enrollMfa,
					json({ setupToken: 'setup', code: '123456' }),
				),
		],
		[
			422,
			'mfa_setup_expired',
			() =>
				invoke(
					api({ enrollMfa: outcome<'enrollMfa'>({ status: 'invalid-setup' }) }).enrollMfa,
					json({ setupToken: 'setup', code: '123456' }),
				),
		],
		[403, 'mfa_enrollment_required', manageMfa('required')],
	];

	for (const [status, code, work, field] of table) {
		const refusal = await answered(work);

		const details = field ? { details: { [field]: [expect.any(String)] } } : {};

		expect([refusal.status, await refusal.json()]).toMatchObject([status, { code, ...details }]);
	}
});

test('a throttled sign-up keeps what its invitation says, and is served where sign-up is', async () => {
	const throttled = (served: Awaited<ReturnType<AccountInvitations['registration']>>) =>
		invoke(
			fixture({ registration: async () => served }, { cookie: true }).web.registrationThrottled,
			page('/register?invitation=1'),
			'guest',
			null,
		);

	const invited = await throttled({ invitation: { email: 'new@example.test', registered: false } });

	expect(invited.status).toBe(429);
	expect(await invited.json()).toMatchObject({ data: { email: 'new@example.test' } });
	expect((await throttled('closed')).headers.get('location')).toBe('/invitation?invitation=1');
	await expect(throttled(null)).rejects.toThrow('Not Found');
});
