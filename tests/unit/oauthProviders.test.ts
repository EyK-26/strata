import { afterEach, describe, expect, mock, test } from 'bun:test';
import { createHash } from 'node:crypto';

import { type GitHubOAuthOptions, GitHubOAuthProvider } from '#core/auth/oauth/providers';
import type { DnsLookup } from '#core/security/safeUrl';

import { restoreEnvVar } from '../helpers/restoreEnv';

let lookup: DnsLookup | undefined;

function githubProvider(options: GitHubOAuthOptions) {
	return new GitHubOAuthProvider({ lookup, ...options });
}

const originalFetch = globalThis.fetch;

const pkce = { codeVerifier: 'v'.repeat(43) };

function mockPublicDns() {
	lookup = async () => [{ address: '1.1.1.1', family: 4 }];
}

function profileEmail(profile: unknown): string {
	return typeof profile === 'object' && profile !== null && 'email' in profile
		? String(profile.email ?? '')
		: '';
}

function mockGitHub(options: {
	profile: unknown;
	emails?: unknown;
	tokenBody?: unknown;
	onToken?: (body: string) => void;
	onProfile?: (headers: Headers) => void;
}) {
	globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);

		if (url.includes('/login/oauth/access_token')) {
			options.onToken?.(String(init?.body ?? ''));

			return Promise.resolve(
				Response.json(
					options.tokenBody === undefined ? { access_token: 'gh-token' } : options.tokenBody,
				),
			);
		}

		if (url.includes('/user/emails')) {
			return Promise.resolve(
				Response.json(
					options.emails ?? [
						{ email: profileEmail(options.profile), primary: true, verified: true },
					],
				),
			);
		}

		options.onProfile?.(new Headers(init?.headers));

		return Promise.resolve(Response.json(options.profile));
	}) as unknown as typeof fetch;
}

afterEach(() => {
	globalThis.fetch = originalFetch;
	lookup = undefined;
});

describe('GitHubOAuthProvider', () => {
	const options = {
		production: true,
		userAgent: 'strata',
		clientId: 'github-client',
		clientSecret: 'github-secret',
		redirectUri: 'https://app.example.com/auth/github/callback',
	};

	test('builds a GitHub authorization url with an S256 PKCE challenge', () => {
		const provider = githubProvider(options);

		const { url: raw, codeVerifier } = provider.createAuthorization('gh-state');

		const url = new URL(raw);

		expect(url.hostname).toBe('github.com');
		expect(url.pathname).toBe('/login/oauth/authorize');
		expect(url.searchParams.get('client_id')).toBe('github-client');
		expect(url.searchParams.get('state')).toBe('gh-state');
		expect(url.searchParams.get('redirect_uri')).toBe(options.redirectUri);
		expect(codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(url.searchParams.get('code_challenge_method')).toBe('S256');
		expect(url.searchParams.get('code_challenge')).toBe(
			createHash('sha256').update(codeVerifier).digest('base64url'),
		);
		expect(provider.createAuthorization('gh-state').codeVerifier).not.toBe(codeVerifier);

		const webUrl = new URL(
			provider.createAuthorization('gh-state', 'https://app.example.com/oauth/github/callback').url,
		);

		expect(webUrl.searchParams.get('redirect_uri')).toBe(
			'https://app.example.com/oauth/github/callback',
		);
	});

	test('refuses an exchange without the PKCE verifier', async () => {
		const provider = githubProvider(options);

		globalThis.fetch = mock(() => {
			throw new Error('No request may leave without a verifier.');
		}) as unknown as typeof fetch;
		for (const missing of [undefined, { codeVerifier: '' }, { codeVerifier: '  ' }]) {
			await expect(provider.exchangeCode('gh-code', undefined, missing)).rejects.toThrow(
				'requires the PKCE code verifier',
			);
		}
	});

	test('sends the code verifier with the token exchange', async () => {
		mockPublicDns();
		let tokenBody = '';

		mockGitHub({
			profile: { id: 7, login: 'octocat', name: 'Octocat' },
			emails: [{ email: 'octo@github.com', primary: true, verified: true }],
			onToken: (body) => {
				tokenBody = body;
			},
		});
		await githubProvider(options).exchangeCode('gh-code', undefined, pkce);
		expect(JSON.parse(tokenBody)).toMatchObject({
			code: 'gh-code',
			code_verifier: pkce.codeVerifier,
		});
	});

	test('exchanges a code using an override redirect uri', async () => {
		mockPublicDns();
		let tokenBody = '';

		mockGitHub({
			profile: {
				id: 7,
				login: 'web-octocat',
				email: 'web@github.com',
				name: 'Web Octocat',
			},
			emails: [{ email: 'web@github.com', primary: true, verified: true }],
			onToken: (body) => {
				tokenBody = body;
			},
		});

		const provider = githubProvider(options);

		await provider.exchangeCode('gh-code', 'https://app.example.com/oauth/github/callback', pkce);

		expect(tokenBody).toContain('https://app.example.com/oauth/github/callback');
	});

	test('exchanges a code for a profile', async () => {
		mockPublicDns();
		const previousUserAgent = process.env.APP_USER_AGENT;

		const previousPrefix = process.env.APP_KEY_PREFIX;

		delete process.env.APP_USER_AGENT;
		delete process.env.APP_KEY_PREFIX;
		let profileUserAgent = '';

		mockGitHub({
			profile: {
				id: 42,
				login: 'octocat',
				email: 'octocat@github.com',
				name: 'The Octocat',
			},
			emails: [{ email: 'octocat@github.com', primary: true, verified: true }],
			onProfile: (headers) => {
				profileUserAgent = headers.get('user-agent') ?? '';
			},
		});

		try {
			const provider = githubProvider(options);

			const profile = await provider.exchangeCode('gh-code', undefined, pkce);

			expect(profile).toEqual({
				providerUserId: '42',
				email: 'octocat@github.com',
				name: 'The Octocat',
			});
			expect(profileUserAgent).toBe('strata');
		} finally {
			restoreEnvVar('APP_USER_AGENT', previousUserAgent);
			restoreEnvVar('APP_KEY_PREFIX', previousPrefix);
		}
	});

	test('falls back to a verified GitHub email list when the profile omits email', async () => {
		mockPublicDns();
		globalThis.fetch = mock((input: string | URL | Request) => {
			const url = String(input);

			if (url.includes('/login/oauth/access_token')) {
				return Promise.resolve(Response.json({ access_token: 'gh-token' }));
			}

			if (url.includes('/user/emails')) {
				return Promise.resolve(
					Response.json([
						{ email: 'other@github.com', primary: false, verified: true },
						{ email: 'primary@github.com', primary: true, verified: true },
					]),
				);
			}

			return Promise.resolve(
				Response.json({
					id: 99,
					login: 'ghost',
					email: null,
					name: null,
				}),
			);
		}) as unknown as typeof fetch;

		const provider = githubProvider(options);

		await expect(provider.exchangeCode('gh-code', undefined, pkce)).resolves.toEqual({
			providerUserId: '99',
			email: 'primary@github.com',
			name: 'ghost',
		});
	});

	test('throws when GitHub has no verified email instead of inventing a noreply address', async () => {
		mockPublicDns();
		globalThis.fetch = mock((input: string | URL | Request) => {
			const url = String(input);

			if (url.includes('/login/oauth/access_token')) {
				return Promise.resolve(Response.json({ access_token: 'gh-token' }));
			}

			if (url.includes('/user/emails')) {
				return Promise.resolve(
					Response.json([{ email: 'unverified@github.com', primary: true, verified: false }]),
				);
			}

			return Promise.resolve(
				Response.json({
					id: 99,
					login: 'ghost',
					email: null,
					name: null,
				}),
			);
		}) as unknown as typeof fetch;

		const provider = githubProvider(options);

		await expect(provider.exchangeCode('gh-code', undefined, pkce)).rejects.toThrow(
			'did not include a verified email address',
		);
	});

	test('ignores an unverified profile email and uses a verified list address', async () => {
		mockPublicDns();
		mockGitHub({
			profile: {
				id: 88,
				login: 'unverified',
				email: 'unverified@github.com',
				name: 'Unverified',
			},
			emails: [
				{ email: 'unverified@github.com', primary: true, verified: false },
				{ email: 'verified@github.com', primary: false, verified: true },
			],
		});

		const provider = githubProvider(options);

		await expect(provider.exchangeCode('gh-code', undefined, pkce)).resolves.toEqual({
			providerUserId: '88',
			email: 'verified@github.com',
			name: 'Unverified',
		});
	});

	test('throws when the profile email is unverified and no verified address exists', async () => {
		mockPublicDns();
		mockGitHub({
			profile: {
				id: 77,
				login: 'ghost',
				email: 'unverified@github.com',
				name: 'Ghost',
			},
			emails: [{ email: 'unverified@github.com', primary: true, verified: false }],
		});

		const provider = githubProvider(options);

		await expect(provider.exchangeCode('gh-code', undefined, pkce)).rejects.toThrow(
			'did not include a verified email address',
		);
	});

	test('sends every request to the address its resolver gives and none to a private one', async () => {
		let address = '1.1.1.1';

		mockGitHub({ profile: { id: 7, login: 'octo', email: 'octo@github.com' } });

		const answer = globalThis.fetch;

		const connected: string[] = [];

		globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
			connected.push(
				`${new URL(String(input)).hostname} ${new Headers(init?.headers).get('host')}`,
			);

			return answer(input, init);
		}) as unknown as typeof fetch;

		const provider = githubProvider({ ...options, lookup: async () => [{ address, family: 4 }] });

		await provider.exchangeCode('gh-code', undefined, pkce);
		address = '127.0.0.1';
		await expect(provider.exchangeCode('gh-code', undefined, pkce)).rejects.toThrow();

		expect(connected).toEqual([
			'1.1.1.1 github.com',
			'1.1.1.1 api.github.com',
			'1.1.1.1 api.github.com',
		]);
	});

	test('uses login as the display name when GitHub omits name', async () => {
		mockPublicDns();
		mockGitHub({
			profile: {
				id: 11,
				login: 'nameless',
				email: 'nameless@github.com',
				name: null,
			},
			emails: [{ email: 'nameless@github.com', primary: true, verified: true }],
		});

		const provider = githubProvider(options);

		await expect(provider.exchangeCode('gh-code', undefined, pkce)).resolves.toEqual({
			providerUserId: '11',
			email: 'nameless@github.com',
			name: 'nameless',
		});
	});

	test('throws when token exchange fails', async () => {
		mockPublicDns();
		globalThis.fetch = mock(() =>
			Promise.resolve(Response.json({ error: 'bad_verification_code' })),
		) as unknown as typeof fetch;

		const provider = githubProvider(options);

		await expect(provider.exchangeCode('bad-code', undefined, pkce)).rejects.toThrow(
			'GitHub OAuth token exchange failed.',
		);
	});
});

describe('GitHubOAuthProvider malformed responses', () => {
	const options = {
		production: true,
		userAgent: 'strata',
		clientId: 'github-client',
		clientSecret: 'github-secret',
		redirectUri: 'https://app.example.com/auth/github/callback',
	};

	const emails = [{ email: 'octo@github.com', primary: true, verified: true }];

	test('rejects a token body that is not an object or carries a non-string token', async () => {
		mockPublicDns();

		for (const tokenBody of [null, 'gh-token', { access_token: 42 }]) {
			mockGitHub({ profile: { id: 1, login: 'octo' }, emails, tokenBody });

			await expect(
				githubProvider(options).exchangeCode('gh-code', undefined, pkce),
			).rejects.toThrow('GitHub OAuth token exchange failed.');
		}
	});

	test('rejects a profile without a usable id or display name', async () => {
		mockPublicDns();

		for (const profile of [
			null,
			'octo',
			{ login: 'octo' },
			{ id: '', login: 'octo' },
			{ id: true, login: 'octo' },
			{ id: 1 },
			{ id: 1, name: 5, login: 6 },
		]) {
			mockGitHub({ profile, emails });

			await expect(
				githubProvider(options).exchangeCode('gh-code', undefined, pkce),
			).rejects.toThrow('GitHub OAuth profile was malformed.');
		}
	});

	test('falls back to the login when the name is not a string', async () => {
		mockPublicDns();
		mockGitHub({ profile: { id: 'abc', name: 5, login: 'octo' }, emails });

		await expect(githubProvider(options).exchangeCode('gh-code', undefined, pkce)).resolves.toEqual(
			{
				providerUserId: 'abc',
				email: 'octo@github.com',
				name: 'octo',
			},
		);
	});
});

test('a malformed GitHub email response cannot supply a verified identity', async () => {
	mockPublicDns();
	mockGitHub({
		profile: { id: 17, login: 'one', email: null },
		emails: { email: 'spoof@example.test', verified: true },
	});
	const provider = githubProvider({
		production: true,
		userAgent: 'strata-test',
		clientId: 'client',
		clientSecret: 'secret',
		redirectUri: 'https://app.example.com/callback',
	});

	await expect(provider.exchangeCode('code', undefined, pkce)).rejects.toThrow('verified email');
});

test('GitHub OAuth keeps the options it was created with and refuses incomplete ones', async () => {
	const options = {
		clientId: 'id',
		clientSecret: 'secret',
		redirectUri: 'https://app.test/callback',
		production: true,
		userAgent: 'owned',
		lookup: async () => [{ address: '1.1.1.1', family: 4 }],
	};

	expect(
		() => new GitHubOAuthProvider({ ...options, production: undefined as unknown as boolean }),
	).toThrow('Explicit GitHub OAuth');
	expect(() => new GitHubOAuthProvider({ ...options, userAgent: ' ' })).toThrow(
		'Explicit GitHub OAuth',
	);

	const agents: (string | null)[] = [];

	mockGitHub({
		profile: { id: 7, login: 'octo', email: 'octo@github.com' },
		onProfile: (headers) => agents.push(headers.get('user-agent')),
	});

	// Not `githubProvider`, which hands the provider a copy of its own.
	const provider = new GitHubOAuthProvider(options);

	options.userAgent = 'changed';
	await provider.exchangeCode('code', undefined, pkce);
	expect(agents).toEqual(['owned']);
});
