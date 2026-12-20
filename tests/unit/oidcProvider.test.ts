import { afterEach, describe, expect, mock, test } from 'bun:test';
import { createSign, generateKeyPairSync } from 'node:crypto';

import { signJwt } from '@getstrata/core/auth/jwt';
import { oidcAccessTokenHash } from '@getstrata/core/auth/oauth/oidcIdToken';
import {
	createOidcHandshake,
	OidcProvider,
	type OidcProviderOptions,
} from '@getstrata/core/auth/oauth/oidcProvider';
import type { DnsLookup } from '@getstrata/core/security/safeUrl';

let lookup: DnsLookup | undefined;

function oidcProvider(options: OidcProviderOptions) {
	return new OidcProvider({
		...options,
		networkPolicy: { production: true, lookup, ...options.networkPolicy },
	});
}

const originalFetch = globalThis.fetch;

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

const rsaJwk = publicKey.export({ format: 'jwk' });

const JWKS = {
	keys: [{ ...rsaJwk, kid: 'test-key', use: 'sig', alg: 'RS256' }],
};

function mockPublicDns() {
	lookup = async () => [{ address: '1.1.1.1', family: 4 }];
}

function signRs256IdToken(payload: Record<string, unknown>, kid = 'test-key'): string {
	const now = Math.floor(Date.now() / 1000);

	const body = {
		iat: now,
		exp: now + 3600,
		email_verified: true,
		at_hash: oidcAccessTokenHash('access-token'),
		...payload,
	};

	const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString(
		'base64url',
	);

	const data = Buffer.from(JSON.stringify(body)).toString('base64url');

	const signingInput = `${header}.${data}`;

	const signature = createSign('RSA-SHA256').update(signingInput).sign(privateKey, 'base64url');

	return `${signingInput}.${signature}`;
}

function requestPath(input: string | URL | Request): string {
	return new URL(String(input)).pathname;
}

function mockOidcNetwork(idToken?: string, tokenBody?: unknown) {
	globalThis.fetch = mock((input: string | URL | Request) => {
		const path = requestPath(input);

		if (path.includes('openid-configuration')) {
			return Promise.resolve(
				Response.json({
					issuer: 'https://issuer.example.com',
					authorization_endpoint: 'https://issuer.example.com/oauth/v2/authorize',
					token_endpoint: 'https://issuer.example.com/token',
					jwks_uri: 'https://issuer.example.com/jwks',
				}),
			);
		}

		if (path === '/jwks') {
			return Promise.resolve(Response.json(JWKS));
		}

		return Promise.resolve(
			Response.json(
				tokenBody === undefined ? { access_token: 'access-token', id_token: idToken } : tokenBody,
			),
		);
	}) as unknown as typeof fetch;
}

afterEach(() => {
	globalThis.fetch = originalFetch;
	lookup = undefined;
});

describe('OidcProvider', () => {
	const options = {
		name: 'oidc-test',
		issuer: 'https://issuer.example.com',
		clientId: 'client-id',
		clientSecret: 'oidc-fixture-client-secret-at-least-32-bytes',
		redirectUri: 'https://app.example.com/callback',
	};

	test.each([
		[undefined, undefined],
		['https://unrelated.example.com/logout', undefined],
		['http://issuer.example.com/logout', undefined],
		['https://name:password@issuer.example.com/logout', undefined],
		['https://issuer.example.com/logout#fragment', undefined],
		[
			'https://issuer.example.com/logout',
			'https://issuer.example.com/logout?client_id=client-id&post_logout_redirect_uri=https%3A%2F%2Fapp.example.com%2Flogin',
		],
	])(
		'builds a connection-owned logout URL only from valid discovery metadata (%s)',
		async (endpoint, expected) => {
			mockPublicDns();
			globalThis.fetch = mock(() =>
				Promise.resolve(
					Response.json({
						issuer: options.issuer,
						authorization_endpoint: `${options.issuer}/authorize`,
						token_endpoint: `${options.issuer}/token`,
						jwks_uri: `${options.issuer}/jwks`,
						end_session_endpoint: endpoint,
					}),
				),
			) as unknown as typeof fetch;

			expect(await oidcProvider(options).endSessionUrl()).toBe(expected);
		},
	);

	test('refuses getAuthorizationUrl so PKCE cannot be discarded', () => {
		const provider = oidcProvider(options);

		expect(() => provider.getAuthorizationUrl('state-123')).toThrow('createAuthorization');
	});

	test('rejects a negative or non-finite clock tolerance at construction', () => {
		for (const clockToleranceSeconds of [-1, Number.NaN, Infinity]) {
			expect(() => oidcProvider({ ...options, clockToleranceSeconds })).toThrow(
				'OIDC clock tolerance must be a non-negative number of seconds.',
			);
		}

		expect(() => oidcProvider({ ...options, clockToleranceSeconds: 0 })).not.toThrow();
	});

	test('rejects unsupported token authentication methods and ID token signing algorithms', () => {
		expect(() =>
			Reflect.construct(OidcProvider, [{ ...options, tokenAuthMethod: 'none' }]),
		).toThrow(
			'OIDC token endpoint authentication must be client_secret_post or client_secret_basic.',
		);
		expect(() =>
			Reflect.construct(OidcProvider, [{ ...options, idTokenAlgorithm: 'HS256' }]),
		).toThrow('OIDC ID token algorithm must be RS256, PS256, or ES256.');
	});

	test('builds an authorization url from discovery', async () => {
		mockPublicDns();
		mockOidcNetwork();
		const provider = oidcProvider(options);

		const url = new URL((await provider.createAuthorization('state-123')).url);

		expect(url.origin).toBe('https://issuer.example.com');
		expect(url.pathname).toBe('/oauth/v2/authorize');
		expect(url.searchParams.get('client_id')).toBe('client-id');
		expect(url.searchParams.get('scope')).toBe('openid email profile');
		expect(url.searchParams.get('state')).toBe('state-123');
		expect(url.searchParams.get('nonce')).toBeTruthy();
		expect(url.searchParams.get('code_challenge')).toBeTruthy();
		expect(url.searchParams.get('code_challenge_method')).toBe('S256');
		expect(url.searchParams.get('redirect_uri')).toBe(options.redirectUri);

		const webUrl = new URL(
			(
				await provider.createAuthorization(
					'state-123',
					'https://app.example.com/oauth/oidc/callback',
				)
			).url,
		);

		expect(webUrl.searchParams.get('redirect_uri')).toBe(
			'https://app.example.com/oauth/oidc/callback',
		);
	});

	test('builds an authorization url with custom scopes', async () => {
		mockPublicDns();
		mockOidcNetwork();
		const provider = oidcProvider({
			...options,
			scopes: ['openid', 'groups'],
		});

		const url = new URL((await provider.createAuthorization('state-456')).url);

		expect(url.searchParams.get('scope')).toBe('openid groups');
	});

	test('createAuthorization returns a handshake with PKCE and nonce', async () => {
		mockPublicDns();
		mockOidcNetwork();
		const provider = oidcProvider(options);

		const { url, handshake } = await provider.createAuthorization('fixed-state');

		const parsed = new URL(url);

		expect(handshake.state).toBe('fixed-state');
		expect(handshake.nonce).toHaveLength(48);
		expect(handshake.codeVerifier.length).toBeGreaterThan(20);
		expect(parsed.searchParams.get('nonce')).toBe(handshake.nonce);
		expect(createOidcHandshake().codeVerifier).not.toBe(handshake.codeVerifier);
	});

	test.each(['client_secret_post', 'client_secret_basic'] as const)(
		'exchanges a code with an override redirect URI and %s credentials',
		async (tokenAuthMethod) => {
			mockPublicDns();
			let tokenRequest: RequestInit | undefined;

			const clientId = 'client:id +/%';

			const clientSecret = 'test credential:+% &/';

			const redirectUri = 'https://app.example.com/oauth/oidc/callback';

			const handshake = createOidcHandshake();

			const idToken = signRs256IdToken({
				sub: 'user-web',
				iss: 'https://issuer.example.com',
				aud: [clientId, 'other'],
				azp: clientId,
				nonce: handshake.nonce,
				email: 'web@example.com',
				name: 'Web OIDC',
			});

			globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
				const path = requestPath(input);

				if (path.includes('openid-configuration')) {
					return Promise.resolve(
						Response.json({
							issuer: 'https://issuer.example.com',
							authorization_endpoint: 'https://issuer.example.com/oauth/v2/authorize',
							token_endpoint: 'https://issuer.example.com/token',
							jwks_uri: 'https://issuer.example.com/jwks',
						}),
					);
				}

				if (path === '/jwks') {
					return Promise.resolve(Response.json(JWKS));
				}

				if (path !== '/token') {
					throw new Error(`Unexpected OIDC request: ${path}`);
				}

				tokenRequest = init;

				return Promise.resolve(Response.json({ access_token: 'access-token', id_token: idToken }));
			}) as unknown as typeof fetch;

			const provider = oidcProvider({ ...options, clientId, clientSecret, tokenAuthMethod });

			await expect(
				provider.exchangeCode('auth-code', redirectUri, handshake),
			).resolves.toMatchObject({
				providerUserId: 'user-web',
				email: 'web@example.com',
			});
			const headers = new Headers(tokenRequest?.headers);

			expect(tokenRequest?.method).toBe('POST');
			expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded');
			expect(Object.fromEntries(new URLSearchParams(String(tokenRequest?.body)))).toEqual({
				grant_type: 'authorization_code',
				code: 'auth-code',
				redirect_uri: redirectUri,
				code_verifier: handshake.codeVerifier,
				...(tokenAuthMethod === 'client_secret_post'
					? { client_id: clientId, client_secret: clientSecret }
					: {}),
			});

			if (tokenAuthMethod === 'client_secret_basic') {
				const expected = Buffer.from(
					'client%3Aid+%2B%2F%25:test+credential%3A%2B%25+%26%2F',
				).toString('base64');

				expect(headers.get('authorization')).toBe(`Basic ${expected}`);
			} else {
				expect(headers.get('authorization')).toBeNull();
			}
		},
	);

	test('exchanges a code for a profile from a signed ID token', async () => {
		mockPublicDns();
		const handshake = createOidcHandshake();

		const idToken = signRs256IdToken({
			sub: 'user-1',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: handshake.nonce,
			email: 'user@example.com',
			name: 'OIDC User',
		});

		mockOidcNetwork(idToken);

		const provider = oidcProvider(options);

		const profile = await provider.exchangeCode('auth-code', options.redirectUri, handshake);

		expect(profile).toEqual({
			providerUserId: 'user-1',
			providerScope: JSON.stringify([options.issuer, options.clientId, '']),
			email: 'user@example.com',
			name: 'OIDC User',
		});
	});

	test('code exchange accepts an ID token without the optional access-token hash', async () => {
		mockPublicDns();
		const handshake = createOidcHandshake();

		mockOidcNetwork(
			signRs256IdToken({
				sub: 'user-no-hash',
				iss: options.issuer,
				aud: options.clientId,
				nonce: handshake.nonce,
				email: 'no-hash@example.test',
				at_hash: undefined,
			}),
		);
		await expect(
			oidcProvider(options).exchangeCode('code', options.redirectUri, handshake),
		).resolves.toMatchObject({ email: 'no-hash@example.test' });
	});

	test('falls back to sub when the ID token omits name', async () => {
		mockPublicDns();
		const handshake = createOidcHandshake();

		const idToken = signRs256IdToken({
			sub: 'user-3',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: handshake.nonce,
			email: 'noname@example.com',
		});

		mockOidcNetwork(idToken);

		const provider = oidcProvider(options);

		await expect(
			provider.exchangeCode('auth-code', options.redirectUri, handshake),
		).resolves.toEqual({
			providerUserId: 'user-3',
			providerScope: JSON.stringify([options.issuer, options.clientId, '']),
			email: 'noname@example.com',
			name: 'user-3',
		});
	});

	test('rejects an ID token without an email address', async () => {
		mockPublicDns();
		const handshake = createOidcHandshake();

		const idToken = signRs256IdToken({
			sub: 'user-2',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: handshake.nonce,
		});

		mockOidcNetwork(idToken);
		const provider = oidcProvider(options);

		await expect(
			provider.exchangeCode('auth-code', options.redirectUri, handshake),
		).rejects.toThrow('did not include an email address');
	});

	test('rejects an ID token whose email is not verified', async () => {
		mockPublicDns();
		const handshake = createOidcHandshake();

		const idToken = signRs256IdToken({
			sub: 'user-2',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: handshake.nonce,
			email: 'user@example.com',
			email_verified: false,
		});

		mockOidcNetwork(idToken);
		const provider = oidcProvider(options);

		await expect(
			provider.exchangeCode('auth-code', options.redirectUri, handshake),
		).rejects.toThrow('email is not verified');
	});

	test('rejects an unsigned userinfo-only token response', async () => {
		mockPublicDns();
		mockOidcNetwork(undefined, { access_token: 'access-token' });

		const provider = oidcProvider(options);

		await expect(provider.exchangeCode('auth-code')).rejects.toThrow('PKCE handshake');
	});

	test('validates a signed ID token when a handshake is present', async () => {
		mockPublicDns();
		const handshake = createOidcHandshake();

		const idToken = signRs256IdToken({
			sub: 'user-jwt',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: handshake.nonce,
			email: 'jwt@example.com',
			name: 'JWT User',
		});

		mockOidcNetwork(idToken);

		const provider = oidcProvider(options);

		await expect(
			provider.exchangeCode('auth-code', options.redirectUri, handshake),
		).resolves.toEqual({
			providerUserId: 'user-jwt',
			providerScope: JSON.stringify([options.issuer, options.clientId, '']),
			email: 'jwt@example.com',
			name: 'JWT User',
		});
	});

	test('rejects a handshake that omits the ID token', async () => {
		mockPublicDns();
		const handshake = createOidcHandshake();

		mockOidcNetwork(undefined, { access_token: 'access-token' });

		const provider = oidcProvider(options);

		await expect(
			provider.exchangeCode('auth-code', options.redirectUri, handshake),
		).rejects.toThrow('did not return an ID token');
	});

	test('rejects a handshake without a verifiable ID token', async () => {
		mockPublicDns();
		const handshake = createOidcHandshake();

		mockOidcNetwork('not-a-jwt');

		const provider = oidcProvider(options);

		await expect(
			provider.exchangeCode('auth-code', options.redirectUri, handshake),
		).rejects.toThrow('OIDC ID token signature is invalid');
	});

	test('rejects HS256 ID tokens', async () => {
		mockPublicDns();
		const handshake = createOidcHandshake();

		const idToken = signJwt(
			{
				sub: 'user-jwt',
				iss: 'https://issuer.example.com',
				aud: 'client-id',
				nonce: handshake.nonce,
				email: 'jwt@example.com',
			},
			{ secret: 'oidc-fixture-client-secret-at-least-32-bytes' },
		);

		mockOidcNetwork(idToken);
		const provider = oidcProvider(options);

		await expect(
			provider.exchangeCode('auth-code', options.redirectUri, handshake),
		).rejects.toThrow('OIDC ID token algorithm must be RS256');
	});

	test('rejects claim mismatches on a signed ID token', async () => {
		mockPublicDns();
		const handshake = createOidcHandshake();

		const provider = oidcProvider(options);

		const cases = [
			{
				claims: {
					sub: 'user-jwt',
					iss: 'https://other-issuer.example.com',
					aud: 'client-id',
					nonce: handshake.nonce,
					email: 'jwt@example.com',
				},
				error: 'issuer mismatch',
			},
			{
				claims: {
					sub: 'user-jwt',
					iss: 'https://issuer.example.com',
					aud: 'other-client',
					nonce: handshake.nonce,
					email: 'jwt@example.com',
				},
				error: 'audience mismatch',
			},
			{
				claims: {
					sub: 'user-jwt',
					iss: 'https://issuer.example.com',
					aud: 'client-id',
					nonce: 'wrong-nonce',
					email: 'jwt@example.com',
				},
				error: 'nonce mismatch',
			},
		] as const;

		for (const item of cases) {
			mockOidcNetwork(signRs256IdToken(item.claims));
			await expect(
				provider.exchangeCode('auth-code', options.redirectUri, handshake),
			).rejects.toThrow(item.error);
		}
	});

	test('rejects a nonce-less ID token when a handshake is present', async () => {
		mockPublicDns();
		const handshake = createOidcHandshake();

		const noNonce = signRs256IdToken({
			sub: 'user-jwt',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			email: 'jwt@example.com',
		});

		mockOidcNetwork(noNonce);
		const provider = oidcProvider(options);

		await expect(
			provider.exchangeCode('auth-code', options.redirectUri, handshake),
		).rejects.toThrow('nonce mismatch');
	});

	test('rejects a nonce-less ID token', async () => {
		mockPublicDns();
		const noNonce = signRs256IdToken({
			sub: 'user-jwt',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
		});

		mockOidcNetwork(noNonce);
		const provider = oidcProvider(options);

		await expect(provider.exchangeCode('auth-code')).rejects.toThrow('PKCE handshake');
	});

	test('throws when token exchange does not return an access token', async () => {
		mockPublicDns();
		mockOidcNetwork(undefined, { error: 'invalid_grant' });

		const provider = oidcProvider(options);

		await expect(provider.exchangeCode('bad-code')).rejects.toThrow('PKCE handshake');
	});

	test('rejects a multi-valued aud without azp', async () => {
		mockPublicDns();
		const handshake = createOidcHandshake();

		const idToken = signRs256IdToken({
			sub: 'user-azp',
			iss: 'https://issuer.example.com',
			aud: ['client-id', 'other'],
			nonce: handshake.nonce,
			email: 'azp@example.com',
		});

		mockOidcNetwork(idToken);
		const provider = oidcProvider(options);

		await expect(
			provider.exchangeCode('auth-code', options.redirectUri, handshake),
		).rejects.toThrow('authorized party mismatch');
	});

	test('rejects a wrong azp', async () => {
		mockPublicDns();
		const handshake = createOidcHandshake();

		const idToken = signRs256IdToken({
			sub: 'user-azp',
			iss: 'https://issuer.example.com',
			aud: ['client-id', 'other'],
			azp: 'other-client',
			nonce: handshake.nonce,
			email: 'azp@example.com',
		});

		mockOidcNetwork(idToken);
		const provider = oidcProvider(options);

		await expect(
			provider.exchangeCode('auth-code', options.redirectUri, handshake),
		).rejects.toThrow('authorized party mismatch');
	});

	test('rejects a wrong at_hash', async () => {
		mockPublicDns();
		const handshake = createOidcHandshake();

		const idToken = signRs256IdToken({
			sub: 'user-hash',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: handshake.nonce,
			email: 'hash@example.com',
			at_hash: oidcAccessTokenHash('other-access-token'),
		});

		mockOidcNetwork(idToken);
		const provider = oidcProvider(options);

		await expect(
			provider.exchangeCode('auth-code', options.redirectUri, handshake),
		).rejects.toThrow('access token hash mismatch');
	});

	test('accepts a valid azp and at_hash pair', async () => {
		mockPublicDns();
		const handshake = createOidcHandshake();

		const idToken = signRs256IdToken({
			sub: 'user-pair',
			iss: 'https://issuer.example.com',
			aud: ['client-id', 'other'],
			azp: 'client-id',
			nonce: handshake.nonce,
			email: 'pair@example.com',
			name: 'Pair User',
		});

		mockOidcNetwork(idToken);
		const provider = oidcProvider(options);

		await expect(
			provider.exchangeCode('auth-code', options.redirectUri, handshake),
		).resolves.toEqual({
			providerUserId: 'user-pair',
			providerScope: JSON.stringify([options.issuer, options.clientId, '']),
			email: 'pair@example.com',
			name: 'Pair User',
		});
	});
});

test('OIDC discovery rejects missing endpoint configuration before exchanging a code', async () => {
	mockPublicDns();
	globalThis.fetch = Object.assign(
		mock(() => Promise.resolve(Response.json({ issuer: 'https://issuer.example.com' }))),
		{ preconnect: originalFetch.preconnect },
	);
	const provider = oidcProvider({
		name: 'missing-endpoint',
		issuer: 'https://issuer.example.com',
		clientId: 'client',
		clientSecret: 'secret',
		redirectUri: 'https://app.example.com/callback',
	});

	await expect(provider.createAuthorization('state')).rejects.toThrow(
		'discovery document did not include',
	);
});

test('OIDC token exchange rejects a response with no access token', async () => {
	mockPublicDns();
	mockOidcNetwork(undefined, {});
	const provider = oidcProvider({
		name: 'missing-token',
		issuer: 'https://issuer.example.com',
		clientId: 'client',
		clientSecret: 'secret',
		redirectUri: 'https://app.example.com/callback',
	});

	await expect(provider.exchangeCode('code', undefined, createOidcHandshake())).rejects.toThrow(
		'token exchange failed',
	);
});

test('OIDC token exchange treats non-object and non-string token members as absent', async () => {
	mockPublicDns();
	const provider = oidcProvider({
		name: 'malformed-token',
		issuer: 'https://issuer.example.com',
		clientId: 'client',
		clientSecret: 'secret',
		redirectUri: 'https://app.example.com/callback',
	});

	for (const body of [null, 'access-token', { access_token: 7, id_token: 'x.y.z' }]) {
		mockOidcNetwork(undefined, body);
		await expect(provider.exchangeCode('code', undefined, createOidcHandshake())).rejects.toThrow(
			'OIDC token exchange failed.',
		);
	}

	mockOidcNetwork(undefined, { access_token: 'access-token', id_token: 7 });
	await expect(provider.exchangeCode('code', undefined, createOidcHandshake())).rejects.toThrow(
		'OIDC token exchange did not return an ID token.',
	);
});

test('provider discovery caches are private to their owner', async () => {
	mockPublicDns();
	mockOidcNetwork();
	const options = {
		name: 'isolated',
		issuer: 'https://issuer.example.com',
		clientId: 'client',
		clientSecret: 'secret',
		redirectUri: 'https://app.example.com/callback',
	};

	const first = oidcProvider(options);

	await first.createAuthorization('state');
	globalThis.fetch = Object.assign(
		mock(() => Promise.resolve(Response.json({ issuer: options.issuer }))),
		{ preconnect: originalFetch.preconnect },
	);
	await first.createAuthorization('state');
	await expect(oidcProvider(options).createAuthorization('state')).rejects.toThrow(
		'did not include',
	);
});

test('an authorized provider email hint can omit its verification flag but cannot assert false', async () => {
	mockPublicDns();
	const issuer = 'https://issuer.example.com';

	const options = {
		name: 'oidc',
		issuer,
		clientId: 'client',
		clientSecret: 'synthetic-idp-secret',
		redirectUri: 'https://app.example.test/auth/oidc/callback',
		emailClaim: 'preferred_username',
	};

	const handshake = createOidcHandshake();

	const claims = {
		sub: 'stable',
		iss: issuer,
		aud: options.clientId,
		nonce: handshake.nonce,
		preferred_username: 'owner@example.test',
	};

	mockOidcNetwork(signRs256IdToken({ ...claims, email_verified: undefined }));
	await expect(
		oidcProvider(options).exchangeCode('code', options.redirectUri, handshake),
	).rejects.toThrow('email is not verified');
	const trusted = oidcProvider({ ...options, trustProviderEmail: true });

	await expect(trusted.exchangeCode('code', options.redirectUri, handshake)).resolves.toMatchObject(
		{ providerUserId: 'stable', email: 'owner@example.test' },
	);
	mockOidcNetwork(signRs256IdToken({ ...claims, email_verified: false }));
	await expect(trusted.exchangeCode('code', options.redirectUri, handshake)).rejects.toThrow(
		'email is not verified',
	);
});
