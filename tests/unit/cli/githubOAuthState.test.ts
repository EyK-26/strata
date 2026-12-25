import { afterEach, expect, spyOn, test } from 'bun:test';

import type { SsoLoginOutcome } from '@getstrata/bootstrap/auth/accounts';
import { SingleSignOnController } from '@getstrata/bootstrap/auth/enterpriseHttp';
import { GitHubOAuthProvider } from '@getstrata/core/auth/oauth/providers';
import { createOAuthState, sealOAuthPkceCookie } from '@getstrata/core/security/oauthState';
import { AuthEvents } from '@getstrata/core/security/securityEvents';

import { authControllerPorts as ports } from '../../helpers/authControllerPorts.ts';

const oauth = { secret: 'package-github-state-regression-secret', production: true };

const config = {
	oauthEnabled: true,
	oauth,
	enterpriseSsoRequired: () => false,
	github: {
		clientId: 'client-id',
		clientSecret: 'client-secret',
		redirectUri: 'https://app.example.test/auth/github/callback',
		production: true,
		userAgent: 'regression-test',
	},
};

let providerExchange: ReturnType<typeof spyOn<GitHubOAuthProvider, 'exchangeCode'>> | undefined;

afterEach(() => providerExchange?.mockRestore());

function githubRoutes(
	exchange: GitHubOAuthProvider['exchangeCode'],
	outcome: SsoLoginOutcome = { status: 'signed-in', response: new Response('signed in') },
) {
	providerExchange = spyOn(GitHubOAuthProvider.prototype, 'exchangeCode').mockImplementation(
		exchange,
	);

	const controller = new SingleSignOnController({
		config,
		events: new AuthEvents({ info() {}, warn() {} }),
		workflows: {
			completeSsoLogin: async () => outcome,
		},
	});

	return { controller, oauth };
}

test("package GitHub callback rejects an attacker's valid state before exchanging their code", async () => {
	let exchanges = 0;

	const { controller, oauth } = githubRoutes(async () => {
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
		const response = await controller.completeGitHub(
			new Request(
				`https://app.example.test/auth/github/callback?code=attacker-code&state=${attacker.state}`,
				{ headers: { cookie } },
			),
			ports,
		);

		expect(response.status).toBe(403);
		expect(exchanges).toBe(0);
		expect(response.headers.get('set-cookie')).toContain('__Host-oauth_pkce=;');
		expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
	}
});

test('package GitHub initiation seals a PKCE verifier, sends it to the exchange and clears it', async () => {
	for (const succeeds of [true, false]) {
		const exchanged: unknown[][] = [];

		const { controller } = githubRoutes(async (...args) => {
			exchanged.push(args);

			if (!succeeds) {
				throw new Error('Provider rejected code');
			}

			return { providerUserId: 'member', email: 'member@example.test', name: 'Member' };
		});

		const start = await controller.startGitHub(
			new Request('https://app.example.test/auth/github'),
			ports,
		);

		expect(start.status).toBe(302);
		const location = new URL(start.headers.get('location') ?? '');

		const state = location.searchParams.get('state');

		expect(location.searchParams.get('code_challenge_method')).toBe('S256');
		const cookie = start.headers.get('set-cookie') ?? '';

		expect(cookie.startsWith('__Host-oauth_pkce=v1.')).toBe(true);
		expect(cookie).toContain('HttpOnly; SameSite=Lax; Secure; Max-Age=600');
		const callback = await controller.completeGitHub(
			new Request(`https://app.example.test/auth/github/callback?code=member-code&state=${state}`, {
				headers: { cookie: cookie.split(';')[0] ?? '' },
			}),
			ports,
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

test('GitHub returns a private provisioning error after a verified provider sign-in', async () => {
	const { controller } = githubRoutes(
		async () => ({ providerUserId: 'member', email: 'member@example.test', name: 'Member' }),
		{ status: 'not-provisioned' },
	);

	const start = await controller.startGitHub(
		new Request('https://app.example.test/auth/github'),
		ports,
	);

	const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');

	const cookie = start.headers.get('set-cookie')?.split(';')[0] ?? '';

	const response = await controller.completeGitHub(
		new Request(`https://app.example.test/auth/github/callback?state=${state}&code=fixture-code`, {
			headers: { cookie, accept: 'text/html' },
		}),
		ports,
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toEqual({
		code: 'forbidden',
		error: 'GitHub user is not provisioned.',
	});
});
