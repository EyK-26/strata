import { expect, test } from 'bun:test';

import {
	enterpriseFailureResponse,
	recordEnterpriseFailure,
} from '@getstrata/bootstrap/auth/accounts';
import * as stateHelpers from '@getstrata/core/security/oauthState';
import { AuthEvents } from '@getstrata/core/security/securityEvents';

import { renderApiAuthRoutes } from '../../../packages/strata-starter/src/auth/renderApiRoutes.ts';
import { createAuthRenderingContext } from '../../../packages/strata-starter/src/auth/renderingContext.ts';
import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import {
	layersFromFlags,
	parseCreateStrataArgs,
} from '../../../packages/strata-starter/src/parseArgs.ts';

function oidcRoutes(succeeds = true) {
	const plan = compileStarterFeatures(layersFromFlags(parseCreateStrataArgs(['--oidc'])));

	const source = renderApiAuthRoutes(createAuthRenderingContext(plan));

	const start = source.indexOf('"/auth/oidc":');

	const callback = source.indexOf('"/auth/oidc/callback":', start);

	const next = source.indexOf('\n        "/', callback + 1);

	const end = next < 0 ? source.indexOf('\n      };', callback) : next;

	if (start < 0 || callback < 0 || end < 0) {
		throw new Error('Generated OIDC route boundaries are missing.');
	}

	const javascript = new Bun.Transpiler({ loader: 'ts' }).transformSync(
		`function getRoutes() { return { ${source.slice(start, end)} }; }`,
	);

	const oauth = { secret: 'generated-oidc-browser-state-secret-at-least-32', production: true };

	const handshake = { nonce: 'synthetic-oidc-nonce', codeVerifier: 'v'.repeat(43) };

	const declarations: Record<string, unknown>[] = [];

	let exchanges = 0;

	const provider = new (class {
		async createAuthorization(state: string) {
			return { url: `https://idp.example.test/authorize?state=${state}`, handshake };
		}
		async exchangeCode(code: string, redirectUri: string, pkce: unknown) {
			exchanges++;
			expect(code).toBe('synthetic-code');
			expect(redirectUri).toBe('https://app.example.test/auth/oidc/callback');
			expect(pkce).toEqual(handshake);

			if (!succeeds) {
				throw new Error('Synthetic IdP rejection');
			}

			return { providerUserId: 'member', email: 'member@example.test', name: 'Member' };
		}
	})();

	const routes: {
		'/auth/oidc': { GET(request: Request, ports: object): Promise<Response> };
		'/auth/oidc/callback': { GET(request: Request, ports: object): Promise<Response> };
	} = new Function(
		'kernel',
		'authServices',
		'createOAuthState',
		'sealOidcPkceCookie',
		'readOidcPkceCookie',
		'verifySignedOAuthStateValue',
		'clearOidcPkceCookie',
		'enterpriseFailureResponse',
		'recordEnterpriseFailure',
		'ssoLoginResponse',
		`${javascript}\nreturn getRoutes();`,
	)(
		{
			route: (handler: unknown, options: Record<string, unknown> = {}) => {
				declarations.push(options);

				return handler;
			},
		},
		{
			// The application's single provider, built once at boot.
			oidc: provider,
			events: new AuthEvents({ info() {}, warn() {} }),
			workflows: {
				completeSsoLogin: async () => ({
					status: 'signed-in',
					response: new Response('signed in'),
				}),
			},
			config: {
				oauthEnabled: true,
				enterpriseLoginAllowed: () => true,
				oauth,
				oidc: {
					issuer: 'https://idp.example.test',
					clientId: 'synthetic-client',
					clientSecret: 'synthetic-client-secret',
					redirectUri: 'https://app.example.test/auth/oidc/callback',
					networkPolicy: { production: true, allowPrivate: false },
				},
			},
		},
		stateHelpers.createOAuthState,
		stateHelpers.sealOidcPkceCookie,
		stateHelpers.readOidcPkceCookie,
		stateHelpers.verifySignedOAuthStateValue,
		stateHelpers.clearOidcPkceCookie,
		enterpriseFailureResponse,
		recordEnterpriseFailure,
		(outcome: { response: Response }) => outcome.response,
	);

	expect(declarations).toEqual([{}, { identity: true }]);

	const initiate = () =>
		routes['/auth/oidc'].GET(new Request('https://app.example.test/auth/oidc'), {
			established: { tenant: { id: 1 } },
		});

	const complete = (state: string, cookie: string) =>
		routes['/auth/oidc/callback'].GET(
			new Request(
				`https://app.example.test/auth/oidc/callback?${new URLSearchParams({
					code: 'synthetic-code',
					state,
				})}`,
				{ headers: { cookie } },
			),
			{ established: { tenant: { id: 1 } } },
		);

	return { initiate, complete, oauth, handshake, exchanges: () => exchanges };
}

test('generated OIDC seals production PKCE and clears the matching cookie after success or failure', async () => {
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

test('generated OIDC rejects browser substitution, unprefixed cookies and SAML state before exchange', async () => {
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
