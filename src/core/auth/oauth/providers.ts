import { createHash, randomBytes } from 'node:crypto';

import { safeFetch } from '../../security/safeFetch';
import type { DnsLookup } from '../../security/safeUrl';

import type { OAuthProfile, OAuthProvider } from './types';

interface GitHubOAuthOptions {
	clientId: string;
	clientSecret: string;
	redirectUri: string;
	readonly production: boolean;
	readonly userAgent: string;
	readonly lookup?: DnsLookup;
}

async function githubVerifiedEmail(
	accessToken: string,
	options: Readonly<GitHubOAuthOptions>,
): Promise<string | null> {
	const emailsResponse = await safeFetch(
		'https://api.github.com/user/emails',
		{
			headers: {
				authorization: `Bearer ${accessToken}`,
				accept: 'application/json',
				'user-agent': options.userAgent,
			},
		},
		{ timeoutMs: 10_000, maxRedirects: 0, production: options.production, lookup: options.lookup },
	);

	const emails: unknown = await emailsResponse.json();

	if (!Array.isArray(emails)) {
		return null;
	}

	const verified = emails.filter(
		(item): item is { email: string; primary?: unknown; verified: true } =>
			typeof item === 'object' &&
			item !== null &&
			'email' in item &&
			typeof item.email === 'string' &&
			Boolean(item.email.trim()) &&
			'verified' in item &&
			item.verified === true,
	);

	const primary = verified.find((item) => item.primary);

	return (primary ?? verified[0])?.email.trim() ?? null;
}

/** Read the profile fields GitHub documents; anything else in the response is ignored. */
function githubProfileFields(profile: unknown): { id: unknown; login: unknown; name: unknown } {
	if (typeof profile !== 'object' || profile === null) {
		return { id: undefined, login: undefined, name: undefined };
	}

	return {
		id: 'id' in profile ? profile.id : undefined,
		login: 'login' in profile ? profile.login : undefined,
		name: 'name' in profile ? profile.name : undefined,
	};
}

class GitHubOAuthProvider implements OAuthProvider {
	readonly name = 'github';

	private readonly options: Readonly<GitHubOAuthOptions>;
	constructor(options: GitHubOAuthOptions) {
		if (
			typeof options.production !== 'boolean' ||
			!options.userAgent?.trim() ||
			(options.lookup !== undefined && typeof options.lookup !== 'function')
		) {
			throw new TypeError('Explicit GitHub OAuth production policy and user agent are required.');
		}

		this.options = Object.freeze({ ...options });
	}

	getAuthorizationUrl(_state: string, _redirectUri = this.options.redirectUri): string {
		throw new Error(
			'GitHubOAuthProvider.getAuthorizationUrl cannot complete PKCE. Use createAuthorization() and pass its codeVerifier to exchangeCode().',
		);
	}

	/** Starts an authorization code flow with PKCE (RFC 7636, S256). Keep the verifier server-side. */
	createAuthorization(
		state: string,
		redirectUri = this.options.redirectUri,
	): { url: string; codeVerifier: string } {
		const codeVerifier = randomBytes(32).toString('base64url');

		const params = new URLSearchParams({
			client_id: this.options.clientId,
			redirect_uri: redirectUri,
			scope: 'read:user user:email',
			state,
			code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'),
			code_challenge_method: 'S256',
		});

		return { url: `https://github.com/login/oauth/authorize?${params.toString()}`, codeVerifier };
	}

	async exchangeCode(
		code: string,
		redirectUri = this.options.redirectUri,
		pkce?: { readonly codeVerifier: string },
	): Promise<OAuthProfile> {
		if (!pkce?.codeVerifier?.trim()) {
			throw new Error(
				'GitHub OAuth token exchange requires the PKCE code verifier from createAuthorization().',
			);
		}

		const tokenResponse = await safeFetch(
			'https://github.com/login/oauth/access_token',
			{
				method: 'POST',
				headers: {
					accept: 'application/json',
					'content-type': 'application/json',
				},
				body: JSON.stringify({
					client_id: this.options.clientId,
					client_secret: this.options.clientSecret,
					code,
					redirect_uri: redirectUri,
					code_verifier: pkce.codeVerifier,
				}),
			},
			{
				timeoutMs: 10_000,
				maxRedirects: 0,
				production: this.options.production,
				lookup: this.options.lookup,
			},
		);

		const tokenBody: unknown = await tokenResponse.json();

		const accessToken =
			typeof tokenBody === 'object' && tokenBody !== null && 'access_token' in tokenBody
				? tokenBody.access_token
				: undefined;

		if (typeof accessToken !== 'string' || !accessToken) {
			throw new Error('GitHub OAuth token exchange failed.');
		}

		const profileResponse = await safeFetch(
			'https://api.github.com/user',
			{
				headers: {
					authorization: `Bearer ${accessToken}`,
					accept: 'application/json',
					'user-agent': this.options.userAgent,
				},
			},
			{
				timeoutMs: 10_000,
				maxRedirects: 0,
				production: this.options.production,
				lookup: this.options.lookup,
			},
		);

		const profile: unknown = await profileResponse.json();

		const email = await githubVerifiedEmail(accessToken, this.options);

		if (!email) {
			throw new Error('GitHub OAuth profile did not include a verified email address.');
		}

		const { id, login, name } = githubProfileFields(profile);

		const displayName = typeof name === 'string' ? name : login;

		// A missing id must never link an account under the literal "undefined".
		if (
			!(typeof id === 'number' || (typeof id === 'string' && id)) ||
			typeof displayName !== 'string'
		) {
			throw new Error('GitHub OAuth profile was malformed.');
		}

		return { providerUserId: String(id), email, name: displayName };
	}
}

class MockOAuthProvider implements OAuthProvider {
	readonly name = 'mock';

	constructor(private readonly profile: OAuthProfile) {}

	getAuthorizationUrl(state: string): string {
		return `https://mock.oauth/authorize?state=${encodeURIComponent(state)}`;
	}

	async exchangeCode(code: string): Promise<OAuthProfile> {
		if (code !== 'valid-code') {
			throw new Error('Invalid OAuth code.');
		}

		return this.profile;
	}
}

export type { GitHubOAuthOptions };
export { GitHubOAuthProvider, MockOAuthProvider };
