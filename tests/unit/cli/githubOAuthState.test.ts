import { expect, test } from 'bun:test';

import { GitHubOAuthProvider } from '@getstrata/core/auth/oauth/providers';
import { privateJsonResponse } from '@getstrata/core/http/response';
import {
	clearOAuthPkceCookie,
	createOAuthState,
	readOAuthPkceCookie,
	sealOAuthPkceCookie,
	verifySignedOAuthStateValue,
} from '@getstrata/core/security/oauthState';

import { renderApiAuthRoutes } from '../../../packages/strata-starter/src/auth/renderApiRoutes.ts';
import { createAuthRenderingContext } from '../../../packages/strata-starter/src/auth/renderingContext.ts';
import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import {
	layersFromFlags,
	parseCreateStrataArgs,
} from '../../../packages/strata-starter/src/parseArgs.ts';

function githubRoutes(exchange: (...args: unknown[]) => Promise<unknown>) {
	const plan = compileStarterFeatures(
		layersFromFlags(parseCreateStrataArgs(['--oauth-github', '--oidc'])),
	);

	const source = renderApiAuthRoutes(createAuthRenderingContext(plan));

	const start = source.indexOf('"/auth/github":');

	const end = source.indexOf('"/auth/oidc":', start);

	if (start < 0 || end < 0) {
		throw new Error('Generated GitHub route boundaries are missing.');
	}

	const javascript = new Bun.Transpiler({ loader: 'ts' }).transformSync(
		`function getRoutes() { return { ${source.slice(start, end)} }; }`,
	);

	const oauth = { secret: 'generated-github-state-regression-secret', production: true };

	const declarations: Record<string, unknown>[] = [];

	const routes = new Function(
		'kernel',
		'authServices',
		'GitHubOAuthProvider',
		'createOAuthState',
		'verifySignedOAuthStateValue',
		'clearOAuthPkceCookie',
		'readOAuthPkceCookie',
		'sealOAuthPkceCookie',
		'privateJsonResponse',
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
			workflows: {
				completeSsoLogin: async () => ({
					status: 'signed-in',
					response: new Response('signed in', { status: 200 }),
				}),
			},
			config: {
				oauthEnabled: true,
				oauth,
				github: {
					clientId: 'client-id',
					clientSecret: 'client-secret',
					redirectUri: 'https://app.example.test/auth/github/callback',
					production: true,
					userAgent: 'regression-test',
				},
			},
		},
		class extends GitHubOAuthProvider {
			override async exchangeCode(...args: unknown[]) {
				return (await exchange(...args)) as Awaited<
					ReturnType<GitHubOAuthProvider['exchangeCode']>
				>;
			}
		},
		createOAuthState,
		verifySignedOAuthStateValue,
		clearOAuthPkceCookie,
		readOAuthPkceCookie,
		sealOAuthPkceCookie,
		privateJsonResponse,
		(outcome: { response: Response }) => outcome.response,
	) as Record<
		'/auth/github' | '/auth/github/callback',
		{ GET: (request: Request, ports: object) => Promise<Response> }
	>;

	expect(declarations).toEqual([{}, { identity: true }]);

	return { routes, oauth };
}

test("generated GitHub callback rejects an attacker's valid state before exchanging their code", async () => {
	let exchanges = 0;

	const { routes, oauth } = githubRoutes(async () => {
		exchanges++;

		return { providerUserId: 'attacker', email: 'attacker@example.test', name: 'Attacker' };
	});

	const verifier = 'v'.repeat(43);

	const attacker = createOAuthState(oauth);

	const otherBrowser = createOAuthState(oauth);

	const otherCookie = sealOAuthPkceCookie(
		{ state: otherBrowser.state, codeVerifier: verifier },
		oauth,
	);

	for (const cookie of ['', otherCookie.split(';')[0] ?? '']) {
		const response = await routes['/auth/github/callback'].GET(
			new Request(
				`https://app.example.test/auth/github/callback?code=attacker-code&state=${attacker.state}`,
				{ headers: { cookie } },
			),
			{},
		);

		expect(response.status).toBe(403);
		expect(exchanges).toBe(0);
		expect(response.headers.get('set-cookie')).toContain('__Host-oauth_pkce=;');
		expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
	}
});

test('generated GitHub initiation seals a PKCE verifier, sends it to the exchange and clears it', async () => {
	for (const succeeds of [true, false]) {
		const exchanged: unknown[][] = [];

		const { routes } = githubRoutes(async (...args) => {
			exchanged.push(args);

			if (!succeeds) {
				throw new Error('Provider rejected code');
			}

			return { providerUserId: 'member', email: 'member@example.test', name: 'Member' };
		});

		const start = await routes['/auth/github'].GET(
			new Request('https://app.example.test/auth/github'),
			{},
		);

		expect(start.status).toBe(302);
		const location = new URL(start.headers.get('location') ?? '');

		const state = location.searchParams.get('state');

		expect(location.searchParams.get('code_challenge_method')).toBe('S256');
		const cookie = start.headers.get('set-cookie') ?? '';

		expect(cookie.startsWith('__Host-oauth_pkce=v1.')).toBe(true);
		expect(cookie).toContain('HttpOnly; SameSite=Lax; Secure; Max-Age=600');
		const callback = await routes['/auth/github/callback'].GET(
			new Request(`https://app.example.test/auth/github/callback?code=member-code&state=${state}`, {
				headers: { cookie: cookie.split(';')[0] ?? '' },
			}),
			{},
		);

		expect(exchanged).toHaveLength(1);
		const [code, , pkce] = exchanged[0] ?? [];

		expect(code).toBe('member-code');
		// The verifier sent to GitHub is the one whose S256 challenge started the flow.
		const verifier = (pkce as { codeVerifier: string }).codeVerifier;

		expect(location.searchParams.get('code_challenge')).toBe(
			new Bun.CryptoHasher('sha256').update(verifier).digest('base64url'),
		);
		expect(callback.status).toBe(succeeds ? 200 : 400);
		expect(callback.headers.get('set-cookie')).toContain('__Host-oauth_pkce=;');
		expect(callback.headers.get('set-cookie')).toContain('Max-Age=0');
	}
});
