import { expect, test } from 'bun:test';

import { SingleSignOnController } from '@getstrata/bootstrap/auth/enterpriseHttp';
import * as stateHelpers from '@getstrata/core/security/oauthState';
import { AuthEvents } from '@getstrata/core/security/securityEvents';

import { authControllerPorts as ports } from '../../helpers/authControllerPorts.ts';

function oidcRoutes(succeeds = true) {
	const oauth = { secret: 'package-oidc-browser-state-secret-at-least-32', production: true };

	const handshake = { nonce: 'synthetic-oidc-nonce', codeVerifier: 'v'.repeat(43) };

	let exchanges = 0;

	const controller = new SingleSignOnController({
		oidc: () => ({
			stateOptions: oauth,
			provider: {
				async createAuthorization(state = 'synthetic-state') {
					return {
						url: `https://idp.example.test/authorize?state=${state}`,
						handshake: { state, ...handshake },
					};
				},
				async exchangeCode(code, redirectUri, pkce) {
					exchanges++;
					expect(code).toBe('synthetic-code');
					expect(redirectUri).toBeUndefined();
					expect(pkce).toEqual(handshake);

					if (!succeeds) {
						throw new Error('Synthetic IdP rejection');
					}

					return { providerUserId: 'member', email: 'member@example.test', name: 'Member' };
				},
			},
		}),
		events: new AuthEvents({ info() {}, warn() {} }),
		workflows: {
			completeSsoLogin: async () => ({ status: 'signed-in', response: new Response('signed in') }),
		},
		config: {
			oauthEnabled: true,
			enterpriseSsoRequired: () => false,
			oauth,
			github: {
				clientId: '',
				clientSecret: '',
				redirectUri: '',
				production: true,
				userAgent: 'test',
			},
		},
	});

	const initiate = () =>
		controller.startOidc(new Request('https://app.example.test/auth/oidc'), ports);

	const complete = (state: string, cookie: string) =>
		controller.completeOidc(
			new Request(
				`https://app.example.test/auth/oidc/callback?${new URLSearchParams({ code: 'synthetic-code', state })}`,
				{ headers: { cookie } },
			),
			ports,
		);

	return { initiate, complete, oauth, handshake, exchanges: () => exchanges };
}

test('package OIDC seals production PKCE and clears the matching cookie after success or failure', async () => {
	for (const succeeds of [true, false]) {
		const fixture = oidcRoutes(succeeds);

		const start = await fixture.initiate();

		expect(start.status).toBe(302);
		const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';

		const cookie = start.headers.get('set-cookie') ?? '';

		expect(cookie.startsWith('__Host-oidc_pkce=v1.')).toBe(true);
		expect(cookie).toContain('Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=600');
		expect(cookie).not.toContain(fixture.handshake.nonce);
		expect(cookie).not.toContain(fixture.handshake.codeVerifier);
		const completed = await fixture.complete(state, cookie.split(';')[0] ?? '');

		expect(completed.status).toBe(succeeds ? 200 : 400);
		expect(fixture.exchanges()).toBe(1);
		expect(completed.headers.get('set-cookie')).toBe(
			'__Host-oidc_pkce=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0',
		);
	}
});

test('package OIDC rejects browser substitution, unprefixed cookies and SAML state before exchange', async () => {
	const fixture = oidcRoutes();

	const first = await fixture.initiate();

	const other = await fixture.initiate();

	const state = new URL(first.headers.get('location') ?? '').searchParams.get('state') ?? '';

	const cookie = first.headers.get('set-cookie')?.split(';')[0] ?? '';

	const saml = stateHelpers.createSamlStateCookie(fixture.oauth);

	const samlPkce =
		stateHelpers
			.sealOidcPkceCookie(
				{
					state: saml.state,
					...fixture.handshake,
				},
				fixture.oauth,
			)
			.split(';')[0] ?? '';

	for (const [returnedState, suppliedCookie] of [
		[state, ''],
		[state, other.headers.get('set-cookie')?.split(';')[0] ?? ''],
		[state, cookie.replace('__Host-', '')],
		[state, `${cookie}x`],
		[saml.state, samlPkce],
	] as const) {
		const denied = await fixture.complete(returnedState, suppliedCookie);

		expect(denied.status).toBe(403);
		expect(fixture.exchanges()).toBe(0);
		expect(denied.headers.get('set-cookie')).toBe(
			'__Host-oidc_pkce=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0',
		);
	}
});
