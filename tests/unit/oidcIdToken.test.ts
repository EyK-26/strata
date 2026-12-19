import { afterEach, describe, expect, mock, test } from 'bun:test';
import { constants, createSign, generateKeyPairSync } from 'node:crypto';

import { createOidcClient, oidcAccessTokenHash } from '@getstrata/core/auth/oauth/oidcIdToken';
import type { DnsLookup } from '@getstrata/core/security/safeUrl';

import { isProductionEnv } from '../../src/core/runtime/appEnv';

let lookup: DnsLookup | undefined;

let client: ReturnType<typeof createOidcClient> | undefined;

function ownedClient() {
	client ??= createOidcClient({
		lookup,
		production: isProductionEnv(),
		allowPrivate: process.env.OIDC_ALLOW_PRIVATE === 'true',
	});

	return client;
}

const loadOidcDiscovery = (issuer: string) => ownedClient().loadDiscovery(issuer);

const verifyOidcIdToken: ReturnType<typeof createOidcClient>['verifyIdToken'] = (token, options) =>
	ownedClient().verifyIdToken(token, options);

const originalFetch = globalThis.fetch;

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

const rsaJwk = publicKey.export({ format: 'jwk' });

function mockPublicDns() {
	lookup = async () => [{ address: '1.1.1.1', family: 4 }];
}

function signRs256IdToken(
	payload: Record<string, unknown>,
	kid: string | undefined = 'test-key',
): string {
	const now = Math.floor(Date.now() / 1000);

	const body = { iat: now, exp: now + 3600, ...payload };

	const header = Buffer.from(
		JSON.stringify({ alg: 'RS256', typ: 'JWT', ...(kid ? { kid } : {}) }),
	).toString('base64url');

	const data = Buffer.from(JSON.stringify(body)).toString('base64url');

	const signingInput = `${header}.${data}`;

	const signature = createSign('RSA-SHA256').update(signingInput).sign(privateKey, 'base64url');

	return `${signingInput}.${signature}`;
}

function requestPath(input: string | URL | Request): string {
	return new URL(String(input)).pathname;
}

/** The URL a request was made for: safeFetch pins it to the resolved address and sends Host. */
function requestedUrl(input: string | URL | Request, init?: RequestInit): URL {
	const url = new URL(String(input));

	const host = new Headers(init?.headers).get('host');

	if (host) {
		url.host = host;
	}

	return url;
}

function mockOidcDocuments(jwks: unknown, discovery: Record<string, unknown> = {}) {
	globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
		const path = requestPath(input);

		if (path.includes('openid-configuration')) {
			return Promise.resolve(
				Response.json({
					// The issuer the document was fetched for, as a conforming IdP reports it.
					issuer: requestedUrl(input, init).href.replace('/.well-known/openid-configuration', ''),
					authorization_endpoint: 'https://issuer.example.com/oauth/v2/authorize',
					token_endpoint: 'https://issuer.example.com/token',
					jwks_uri: 'https://issuer.example.com/jwks',
					...discovery,
				}),
			);
		}

		return Promise.resolve(Response.json(jwks));
	}) as unknown as typeof fetch;
}

afterEach(() => {
	globalThis.fetch = originalFetch;
	lookup = undefined;
	client = undefined;
});

describe('oidcIdToken', () => {
	const options = {
		issuer: 'https://issuer.example.com',
		clientId: 'client-id',
		nonce: 'nonce-1',
		jwksUri: 'https://issuer.example.com/jwks',
	};

	test('treats an unparsable issuer as a blocked private host', async () => {
		const previousEnv = process.env.APP_ENV;

		const previousNode = process.env.NODE_ENV;

		process.env.APP_ENV = 'local';
		process.env.NODE_ENV = 'test';
		try {
			await expect(loadOidcDiscovery('http://[')).rejects.toThrow();
		} finally {
			if (previousEnv === undefined) {
				delete process.env.APP_ENV;
			} else {
				process.env.APP_ENV = previousEnv;
			}

			if (previousNode === undefined) {
				delete process.env.NODE_ENV;
			} else {
				process.env.NODE_ENV = previousNode;
			}
		}
	});

	test('loads discovery from a loopback issuer outside production', async () => {
		const previousEnv = process.env.APP_ENV;

		const previousNode = process.env.NODE_ENV;

		const previousAllow = process.env.OIDC_ALLOW_PRIVATE;

		process.env.APP_ENV = 'local';
		process.env.NODE_ENV = 'test';
		delete process.env.OIDC_ALLOW_PRIVATE;
		mockOidcDocuments({ keys: [] });
		try {
			const discovery = await loadOidcDiscovery('http://127.0.0.1:9');

			expect(discovery.authorization_endpoint).toContain('issuer.example.com');
		} finally {
			if (previousEnv === undefined) {
				delete process.env.APP_ENV;
			} else {
				process.env.APP_ENV = previousEnv;
			}

			if (previousNode === undefined) {
				delete process.env.NODE_ENV;
			} else {
				process.env.NODE_ENV = previousNode;
			}

			if (previousAllow === undefined) {
				delete process.env.OIDC_ALLOW_PRIVATE;
			} else {
				process.env.OIDC_ALLOW_PRIVATE = previousAllow;
			}
		}
	});

	test('blocks a private non-loopback issuer unless OIDC_ALLOW_PRIVATE=true', async () => {
		const previousEnv = process.env.APP_ENV;

		const previousNode = process.env.NODE_ENV;

		const previousAllow = process.env.OIDC_ALLOW_PRIVATE;

		process.env.APP_ENV = 'local';
		process.env.NODE_ENV = 'test';
		delete process.env.OIDC_ALLOW_PRIVATE;
		mockOidcDocuments({ keys: [] });
		try {
			await expect(loadOidcDiscovery('http://10.0.0.8')).rejects.toThrow('blocked host');
			process.env.OIDC_ALLOW_PRIVATE = 'true';
			await expect(loadOidcDiscovery('http://10.0.0.8')).rejects.toThrow('blocked host');
			client = undefined;
			const discovery = await loadOidcDiscovery('http://10.0.0.8');

			expect(discovery.token_endpoint).toContain('issuer.example.com');
		} finally {
			if (previousEnv === undefined) {
				delete process.env.APP_ENV;
			} else {
				process.env.APP_ENV = previousEnv;
			}

			if (previousNode === undefined) {
				delete process.env.NODE_ENV;
			} else {
				process.env.NODE_ENV = previousNode;
			}

			if (previousAllow === undefined) {
				delete process.env.OIDC_ALLOW_PRIVATE;
			} else {
				process.env.OIDC_ALLOW_PRIVATE = previousAllow;
			}
		}
	});

	test('production ignores loopback discovery and OIDC_ALLOW_PRIVATE', async () => {
		const previousEnv = process.env.APP_ENV;

		const previousAllow = process.env.OIDC_ALLOW_PRIVATE;

		process.env.APP_ENV = 'production';
		process.env.OIDC_ALLOW_PRIVATE = 'true';
		mockOidcDocuments({ keys: [] });
		try {
			await expect(loadOidcDiscovery('https://127.0.0.1')).rejects.toThrow('blocked host');
		} finally {
			if (previousEnv === undefined) {
				delete process.env.APP_ENV;
			} else {
				process.env.APP_ENV = previousEnv;
			}

			if (previousAllow === undefined) {
				delete process.env.OIDC_ALLOW_PRIVATE;
			} else {
				process.env.OIDC_ALLOW_PRIVATE = previousAllow;
			}
		}
	});

	test('rejects discovery documents that omit required endpoints', async () => {
		mockPublicDns();
		mockOidcDocuments(
			{ keys: [] },
			{
				issuer: 'https://issuer.example.com',
				jwks_uri: '',
				token_endpoint: '',
				authorization_endpoint: '',
			},
		);
		await expect(loadOidcDiscovery('https://issuer.example.com')).rejects.toThrow(
			'authorization_endpoint, jwks_uri, and token_endpoint',
		);
	});

	test('reuses discovery and JWKS within the cache TTL', async () => {
		mockPublicDns();
		let discoveryCalls = 0;

		let jwksCalls = 0;

		const token = signRs256IdToken({
			sub: 'user-1',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: 'nonce-1',
		});

		globalThis.fetch = mock((input: string | URL | Request) => {
			const path = requestPath(input);

			if (path.includes('openid-configuration')) {
				discoveryCalls += 1;

				return Promise.resolve(
					Response.json({
						issuer: 'https://issuer.example.com',
						authorization_endpoint: 'https://issuer.example.com/oauth/v2/authorize',
						token_endpoint: 'https://issuer.example.com/token',
						jwks_uri: 'https://issuer.example.com/jwks',
					}),
				);
			}

			jwksCalls += 1;

			return Promise.resolve(
				Response.json({ keys: [{ ...rsaJwk, kid: 'test-key', alg: 'RS256' }] }),
			);
		}) as unknown as typeof fetch;

		await loadOidcDiscovery('https://issuer.example.com');
		await loadOidcDiscovery('https://issuer.example.com');
		await verifyOidcIdToken(token, options);
		await verifyOidcIdToken(token, options);
		expect(discoveryCalls).toBe(1);
		expect(jwksCalls).toBe(1);
	});

	test('preserves the exact issuer claim while stripping its slash only for discovery', async () => {
		mockPublicDns();
		const issuer = 'https://issuer.example.com/tenant/';

		const paths: string[] = [];

		globalThis.fetch = Object.assign(
			async (input: Parameters<typeof fetch>[0]) => {
				const path = requestPath(input);

				paths.push(path);

				return Response.json(
					path.includes('openid-configuration')
						? {
								issuer,
								authorization_endpoint: 'https://issuer.example.com/authorize',
								token_endpoint: 'https://issuer.example.com/token',
								jwks_uri: options.jwksUri,
							}
						: { keys: [{ ...rsaJwk, kid: 'test-key' }] },
				);
			},
			{ preconnect: originalFetch.preconnect },
		);

		await loadOidcDiscovery(issuer);
		expect(paths).toEqual(['/tenant/.well-known/openid-configuration']);
		const claims = { sub: 'user', iss: issuer, aud: 'client-id', nonce: 'nonce-1' };

		await expect(
			verifyOidcIdToken(signRs256IdToken(claims), {
				...options,
				issuer,
			}),
		).resolves.toMatchObject({ iss: issuer });
		await expect(
			verifyOidcIdToken(signRs256IdToken({ ...claims, iss: issuer.slice(0, -1) }), {
				...options,
				issuer,
			}),
		).rejects.toThrow('issuer mismatch');
	});

	test('allows absent at_hash in a code-flow ID token but rejects malformed supplied hashes', async () => {
		mockPublicDns();
		mockOidcDocuments({ keys: [{ ...rsaJwk, kid: 'test-key' }] });
		const claims = { sub: 'user', iss: options.issuer, aud: 'client-id', nonce: 'nonce-1' };

		await expect(
			verifyOidcIdToken(signRs256IdToken(claims), {
				...options,
				accessToken: 'access-token',
			}),
		).resolves.toMatchObject({ sub: 'user' });
		for (const at_hash of [null, 1, '', false]) {
			await expect(
				verifyOidcIdToken(signRs256IdToken({ ...claims, at_hash }), {
					...options,
					accessToken: 'access-token',
				}),
			).rejects.toThrow('access token hash mismatch');
		}
	});

	test('rejects an empty JWKS document', async () => {
		mockPublicDns();
		mockOidcDocuments({ keys: [] });
		const token = signRs256IdToken({
			sub: 'user-1',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: 'nonce-1',
		});

		await expect(verifyOidcIdToken(token, options)).rejects.toThrow('signing keys');
	});

	test('rejects a JWKS body that is not a key list', async () => {
		mockPublicDns();
		mockOidcDocuments({ keys: 'nope' });
		const token = signRs256IdToken({
			sub: 'user-1',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: 'nonce-1',
		});

		await expect(verifyOidcIdToken(token, options)).rejects.toThrow('signing keys');
	});

	test('rejects malformed JWT JSON parts', async () => {
		mockPublicDns();
		mockOidcDocuments({ keys: [{ ...rsaJwk, kid: 'test-key' }] });
		const junk = Buffer.from('not-json').toString('base64url');

		await expect(verifyOidcIdToken(`${junk}.${junk}.sig`, options)).rejects.toThrow(
			'OIDC ID token algorithm must be RS256',
		);
	});

	test('skips non-RSA JWKs and invalid RSA material', async () => {
		mockPublicDns();
		mockOidcDocuments({
			keys: [
				{ kty: 'EC', kid: 'test-key', n: 'n', e: 'e' },
				{ kty: 'RSA', kid: 'test-key', n: '%%%', e: 'AQAB' },
			],
		});
		const token = signRs256IdToken({
			sub: 'user-1',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: 'nonce-1',
		});

		await expect(verifyOidcIdToken(token, options)).rejects.toThrow('signature is invalid');
	});

	test.each([{ use: 'enc' }, { key_ops: ['sign'] }, { key_ops: 'verify' }])(
		'ignores a JWK without permission to verify signatures: %o',
		(restrictions) => {
			mockPublicDns();
			mockOidcDocuments({ keys: [{ ...rsaJwk, kid: 'test-key', ...restrictions }] });
			const token = signRs256IdToken({
				sub: 'user-1',
				iss: options.issuer,
				aud: options.clientId,
				nonce: options.nonce,
			});

			return expect(verifyOidcIdToken(token, options)).rejects.toThrow('signing keys');
		},
	);

	test('rejects a JWK whose advertised algorithm differs from the ID token algorithm', async () => {
		mockPublicDns();
		mockOidcDocuments({ keys: [{ ...rsaJwk, kid: 'test-key', alg: 'PS256' }] });
		const token = signRs256IdToken({
			sub: 'user-1',
			iss: options.issuer,
			aud: options.clientId,
			nonce: options.nonce,
		});

		await expect(verifyOidcIdToken(token, options)).rejects.toThrow('signature is invalid');
	});

	test.each([1, ' ', 'x'.repeat(256)])(
		'rejects a signed token without a stable string subject: %p',
		async (sub) => {
			mockPublicDns();
			mockOidcDocuments({
				keys: [{ ...rsaJwk, kid: 'test-key', use: 'sig', key_ops: ['verify'] }],
			});
			const token = signRs256IdToken({
				sub,
				iss: options.issuer,
				aud: options.clientId,
				nonce: options.nonce,
			});

			await expect(verifyOidcIdToken(token, options)).rejects.toThrow(
				'did not include a stable subject',
			);
		},
	);

	test('rejects a token whose signature does not match the JWKS key', async () => {
		mockPublicDns();
		mockOidcDocuments({ keys: [{ ...rsaJwk, kid: 'test-key' }] });
		const payload = {
			sub: 'user-1',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: 'nonce-1',
		};

		const valid = signRs256IdToken(payload);

		const { privateKey: otherKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

		const signingInput = valid.slice(0, valid.lastIndexOf('.'));

		const foreignSignature = createSign('RSA-SHA256')
			.update(signingInput)
			.sign(otherKey, 'base64url');

		const foreign = `${signingInput}.${foreignSignature}`;

		expect(foreign).not.toBe(valid);
		await expect(verifyOidcIdToken(foreign, options)).rejects.toThrow('signature is invalid');
	});

	test('rejects expired and not-yet-valid ID tokens', async () => {
		mockPublicDns();
		mockOidcDocuments({ keys: [{ ...rsaJwk, kid: 'test-key' }] });
		const expired = signRs256IdToken({
			sub: 'user-1',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: 'nonce-1',
			exp: Math.floor(Date.now() / 1000) - 120,
		});

		await expect(verifyOidcIdToken(expired, options)).rejects.toThrow('is expired');

		const notYet = signRs256IdToken({
			sub: 'user-1',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: 'nonce-1',
			nbf: Math.floor(Date.now() / 1000) + 3600,
		});

		await expect(verifyOidcIdToken(notYet, options)).rejects.toThrow('not yet valid');
	});

	describe('clock skew', () => {
		const now = () => Math.floor(Date.now() / 1000);

		const claims = {
			sub: 'user-1',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: 'nonce-1',
		};

		// Offsets keep 30 seconds or more from each boundary, so test runtime cannot cross one.
		test.each([
			['exp 30 s ago (inside the 60 s default)', () => ({ exp: now() - 30 }), null],
			['exp 90 s ago', () => ({ exp: now() - 90 }), 'is expired'],
			['nbf 30 s ahead (inside the 60 s default)', () => ({ nbf: now() + 30 }), null],
			['nbf 90 s ahead', () => ({ nbf: now() + 90 }), 'not yet valid'],
			['iat 30 s ahead (inside the 60 s default)', () => ({ iat: now() + 30 }), null],
			['iat 90 s ahead', () => ({ iat: now() + 90 }), 'issue time is invalid'],
			['no iat', () => ({ iat: undefined }), 'issue time is invalid'],
			['string iat', () => ({ iat: String(now()) }), 'issue time is invalid'],
			['string nbf', () => ({ nbf: String(now()) }), 'not yet valid'],
		] as const)('%s', async (_name, override, error) => {
			mockPublicDns();
			mockOidcDocuments({ keys: [{ ...rsaJwk, kid: 'test-key' }] });
			const token = signRs256IdToken({ ...claims, ...override() });

			if (error) {
				await expect(verifyOidcIdToken(token, options)).rejects.toThrow(error);
			} else {
				await expect(verifyOidcIdToken(token, options)).resolves.toMatchObject({ sub: 'user-1' });
			}
		});

		test('a configured tolerance replaces the default', async () => {
			mockPublicDns();
			mockOidcDocuments({ keys: [{ ...rsaJwk, kid: 'test-key' }] });
			const skewed = signRs256IdToken({ ...claims, nbf: now() + 30 });

			await expect(
				verifyOidcIdToken(skewed, { ...options, clockToleranceSeconds: 0 }),
			).rejects.toThrow('not yet valid');
			await expect(
				verifyOidcIdToken(signRs256IdToken({ ...claims, exp: now() - 90 }), {
					...options,
					clockToleranceSeconds: 120,
				}),
			).resolves.toMatchObject({ sub: 'user-1' });
			for (const clockToleranceSeconds of [-1, Number.NaN, Infinity]) {
				await expect(
					verifyOidcIdToken(skewed, { ...options, clockToleranceSeconds }),
				).rejects.toThrow('clock tolerance must be a non-negative number');
			}
		});
	});

	test('rejects a discovery document whose issuer differs from the configured issuer', async () => {
		mockPublicDns();
		for (const issuer of [
			'https://evil.example.com',
			'https://issuer.example.com/',
			'HTTPS://ISSUER.EXAMPLE.COM',
			undefined,
			42,
		]) {
			client = undefined;
			mockOidcDocuments({ keys: [] }, { issuer });
			await expect(loadOidcDiscovery('https://issuer.example.com')).rejects.toThrow(
				'OIDC discovery issuer does not match the configured issuer.',
			);
		}

		client = undefined;
		mockOidcDocuments({ keys: [] });
		await expect(loadOidcDiscovery('https://issuer.example.com')).resolves.toMatchObject({
			issuer: 'https://issuer.example.com',
		});
	});

	test('rejects a signed token without a subject', async () => {
		mockPublicDns();
		mockOidcDocuments({ keys: [{ ...rsaJwk, kid: 'test-key' }] });
		const token = signRs256IdToken({
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: 'nonce-1',
		});

		await expect(verifyOidcIdToken(token, options)).rejects.toThrow('signature is invalid');
	});

	test('drops non-object JWKS entries and keeps verifying with the valid key', async () => {
		mockPublicDns();
		mockOidcDocuments({ keys: [null, 'junk', { ...rsaJwk, kid: 'test-key' }] });
		const token = signRs256IdToken({
			sub: 'user-1',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: 'nonce-1',
		});

		await expect(verifyOidcIdToken(token, options)).resolves.toMatchObject({ sub: 'user-1' });
	});

	test('rejects a JWKS whose entries are all non-objects', async () => {
		mockPublicDns();
		mockOidcDocuments({ keys: [null, 7] });
		const token = signRs256IdToken({ sub: 'user-1' });

		await expect(verifyOidcIdToken(token, options)).rejects.toThrow(
			'OIDC JWKS document did not include signing keys.',
		);
	});

	test('never selects a key by a non-string kid or builds one from non-string material', async () => {
		mockPublicDns();
		mockOidcDocuments({
			keys: [
				{ ...rsaJwk, kid: 7 },
				{ ...rsaJwk, kid: 'test-key', n: 1 },
			],
		});
		const token = signRs256IdToken({
			sub: 'user-1',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: 'nonce-1',
		});

		await expect(verifyOidcIdToken(token, options)).rejects.toThrow('signature is invalid');
	});

	test('rejects a signed token whose subject is not a string or number', async () => {
		mockPublicDns();
		mockOidcDocuments({ keys: [{ ...rsaJwk, kid: 'test-key' }] });

		for (const sub of [true, { id: 1 }, ['user-1']]) {
			const token = signRs256IdToken({
				sub,
				iss: 'https://issuer.example.com',
				aud: 'client-id',
				nonce: 'nonce-1',
			});

			await expect(verifyOidcIdToken(token, options)).rejects.toThrow('signature is invalid');
		}
	});

	test('verifies a token against every key when kid is omitted', async () => {
		mockPublicDns();
		mockOidcDocuments({
			keys: [
				{ kty: 'EC', kid: 'ec-key' },
				{ ...rsaJwk, kid: 'other-key' },
			],
		});
		const token = signRs256IdToken(
			{
				sub: 'user-1',
				iss: 'https://issuer.example.com',
				aud: 'client-id',
				nonce: 'nonce-1',
			},
			'',
		);

		await expect(verifyOidcIdToken(token, options)).resolves.toMatchObject({ sub: 'user-1' });
	});

	test('refetches JWKS when the token kid is missing from the cache', async () => {
		mockPublicDns();
		let jwksCalls = 0;

		const token = signRs256IdToken({
			sub: 'user-1',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: 'nonce-1',
		});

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

			jwksCalls += 1;

			if (jwksCalls === 1) {
				return Promise.resolve(
					Response.json({ keys: [{ ...rsaJwk, kid: 'old-key', alg: 'RS256' }] }),
				);
			}

			return Promise.resolve(
				Response.json({ keys: [{ ...rsaJwk, kid: 'test-key', alg: 'RS256' }] }),
			);
		}) as unknown as typeof fetch;

		await expect(verifyOidcIdToken(token, options)).resolves.toMatchObject({ sub: 'user-1' });
		expect(jwksCalls).toBe(2);
	});

	test('rejects a multi-valued aud without azp', async () => {
		mockPublicDns();
		mockOidcDocuments({ keys: [{ ...rsaJwk, kid: 'test-key' }] });
		const token = signRs256IdToken({
			sub: 'user-1',
			iss: 'https://issuer.example.com',
			aud: ['client-id', 'other'],
			nonce: 'nonce-1',
		});

		await expect(verifyOidcIdToken(token, options)).rejects.toThrow('authorized party mismatch');
	});

	test('rejects a wrong azp even when aud is a single client id', async () => {
		mockPublicDns();
		mockOidcDocuments({ keys: [{ ...rsaJwk, kid: 'test-key' }] });
		const token = signRs256IdToken({
			sub: 'user-1',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			azp: 'other-client',
			nonce: 'nonce-1',
		});

		await expect(verifyOidcIdToken(token, options)).rejects.toThrow('authorized party mismatch');
	});

	test('rejects at_hash when the access token is omitted', async () => {
		mockPublicDns();
		mockOidcDocuments({ keys: [{ ...rsaJwk, kid: 'test-key' }] });
		const token = signRs256IdToken({
			sub: 'user-1',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: 'nonce-1',
			at_hash: oidcAccessTokenHash('access-token'),
		});

		await expect(verifyOidcIdToken(token, options)).rejects.toThrow('access token hash mismatch');
	});

	test('rejects a wrong at_hash when an access token is present', async () => {
		mockPublicDns();
		mockOidcDocuments({ keys: [{ ...rsaJwk, kid: 'test-key' }] });
		const token = signRs256IdToken({
			sub: 'user-1',
			iss: 'https://issuer.example.com',
			aud: 'client-id',
			nonce: 'nonce-1',
			at_hash: oidcAccessTokenHash('other-access-token'),
		});

		await expect(
			verifyOidcIdToken(token, { ...options, accessToken: 'access-token' }),
		).rejects.toThrow('access token hash mismatch');
	});

	test('accepts a matching azp and at_hash pair', async () => {
		mockPublicDns();
		mockOidcDocuments({ keys: [{ ...rsaJwk, kid: 'test-key' }] });
		const token = signRs256IdToken({
			sub: 'user-1',
			iss: 'https://issuer.example.com',
			aud: ['client-id', 'other'],
			azp: 'client-id',
			nonce: 'nonce-1',
			at_hash: oidcAccessTokenHash('access-token'),
		});

		await expect(
			verifyOidcIdToken(token, { ...options, accessToken: 'access-token' }),
		).resolves.toMatchObject({ sub: 'user-1', azp: 'client-id' });
	});
});

test('owned OIDC policies stay isolated after caller and environment mutations', async () => {
	const previous = process.env.APP_ENV;

	const permissive = { production: false, allowPrivate: true };

	const local = createOidcClient(permissive);

	const production = createOidcClient({ production: true, allowPrivate: true });

	permissive.production = true;
	permissive.allowPrivate = false;
	process.env.APP_ENV = 'production';
	mockOidcDocuments({ keys: [] });
	try {
		await expect(local.loadDiscovery('http://127.0.0.1:19')).resolves.toBeDefined();
		// Another owner cannot reuse the permissive owner's discovery cache.
		await expect(production.loadDiscovery('http://127.0.0.1:19')).rejects.toThrow();
		process.env.APP_ENV = 'local';
		await expect(production.loadDiscovery('https://127.0.0.1:20')).rejects.toThrow('blocked host');
		await expect(local.loadDiscovery('http://127.0.0.1:21')).resolves.toBeDefined();
	} finally {
		if (previous === undefined) {
			delete process.env.APP_ENV;
		} else {
			process.env.APP_ENV = previous;
		}
	}
});

test('pins ES256 and PS256 to the configured algorithm and verifies valid provider tokens', async () => {
	mockPublicDns();
	const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });

	const issuer = 'https://issuer.example.com';

	const now = Math.floor(Date.now() / 1000);

	const options = { issuer, clientId: 'client', nonce: 'issuer-nonce', jwksUri: `${issuer}/jwks` };

	for (const algorithm of ['ES256', 'PS256'] as const) {
		const keys = algorithm === 'ES256' ? ec : { publicKey, privateKey };

		const jwk = { ...keys.publicKey.export({ format: 'jwk' }), kid: algorithm, alg: algorithm };

		const header = Buffer.from(JSON.stringify({ alg: algorithm, kid: algorithm })).toString(
			'base64url',
		);

		const claims = Buffer.from(
			JSON.stringify({
				sub: 'durable-user',
				iss: issuer,
				aud: options.clientId,
				nonce: options.nonce,
				iat: now,
				exp: now + 60,
			}),
		).toString('base64url');

		const signed = `${header}.${claims}`;

		const signer = createSign('sha256');

		signer.update(signed);
		const signature = signer.sign(
			algorithm === 'ES256'
				? { key: keys.privateKey, dsaEncoding: 'ieee-p1363' }
				: { key: keys.privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
			'base64url',
		);

		const token = `${signed}.${signature}`;

		const verifier = createOidcClient({ production: true, lookup });

		if (algorithm === 'ES256') {
			const unusableKeys = [
				{ ...jwk, crv: 'P-384' },
				{ ...jwk, x: undefined },
				{ ...jwk, x: 'AA', y: 'AA' },
			];

			mockOidcDocuments({ keys: unusableKeys });
			const rejected = createOidcClient({ production: true, lookup });

			await expect(rejected.verifyIdToken(token, { ...options, algorithm })).rejects.toThrow(
				'signature is invalid',
			);
			mockOidcDocuments({ keys: [...unusableKeys, jwk] });
		} else {
			mockOidcDocuments({ keys: [jwk] });
		}

		await expect(verifier.verifyIdToken(token, { ...options, algorithm })).resolves.toMatchObject({
			sub: 'durable-user',
		});
		await expect(verifier.verifyIdToken(token, options)).rejects.toThrow(
			'OIDC ID token algorithm must be RS256',
		);
	}
});

test('OIDC rejects invalid network policy and issuer URLs before outbound work', async () => {
	for (const policy of [
		{},
		{ production: true, lookup: true },
		{ production: false, allowPrivate: 'yes' },
	]) {
		expect(() => Reflect.apply(createOidcClient, undefined, [policy])).toThrow(
			'OIDC requires an explicit valid network policy.',
		);
	}

	const dns = mock(async () => [{ address: '1.1.1.1', family: 4 as const }]);

	const client = createOidcClient({ production: false, lookup: dns });

	for (const issuer of [
		' https://idp.example.test',
		'ftp://idp.example.test',
		'https://user:password@idp.example.test',
		'https://idp.example.test?query=1',
		'https://idp.example.test#fragment',
	]) {
		await expect(client.loadDiscovery(issuer)).rejects.toThrow('Invalid OIDC issuer URL.');
	}

	expect(dns).not.toHaveBeenCalled();
	expect(client.fetchOptions('invalid URL')).toMatchObject({
		production: false,
		allowPrivate: false,
	});
});
