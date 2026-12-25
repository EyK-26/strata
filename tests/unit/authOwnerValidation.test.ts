import { expect, mock, test } from 'bun:test';

import { createOidcClient } from '@getstrata/core/auth/oauth/oidcIdToken';
import {
	createPasswordConfirmCookie,
	hasFreshPasswordConfirmation,
} from '@getstrata/core/auth/passwordConfirmCookie';
import { createSessionCookie, readSession } from '@getstrata/core/auth/sessionCookie';
import type { DnsLookup } from '@getstrata/core/security/safeUrl';

import { restoreEnvVar } from '../helpers/restoreEnv';

let lookup: DnsLookup | undefined;

test('session and password-confirmation writers reject missing owner keys instead of using ambient credentials', () => {
	const previous = process.env.SESSION_SECRET;

	process.env.SESSION_SECRET = 'ambient-session-key-must-not-be-selected';
	const config = {
		cookieName: 'owner_session',
		ttlSeconds: 300,
		rememberTtlSeconds: 600,
		production: false,
		secret: 'explicit-session-key',
	};

	const confirmation = { ...config, cookieName: 'owner_confirm' };

	try {
		expect(() =>
			createSessionCookie(7, { authVersion: 0 }, { ...config, secret: undefined as never }),
		).toThrow('Explicit session secret is required.');
		expect(() =>
			createPasswordConfirmCookie(7, 0, { ...confirmation, secret: undefined as never }),
		).toThrow('Explicit password confirmation secret is required.');
		const session = createSessionCookie(7, { authVersion: 0 }, config).split(';')[0] ?? '';

		expect(
			readSession(new Request('http://fixture', { headers: { cookie: session } }), config)?.userId,
		).toBe(7);
		const confirmed = createPasswordConfirmCookie(7, 0, confirmation).split(';')[0] ?? '';

		expect(
			hasFreshPasswordConfirmation(
				new Request('http://fixture', { headers: { cookie: confirmed } }),
				7,
				0,
				confirmation,
			),
		).toBe(true);
	} finally {
		restoreEnvVar('SESSION_SECRET', previous);
	}
});

test('OIDC client rejects malformed captured network policies before outbound requests', () => {
	for (const policy of [{ production: 'false' }, { production: false, allowPrivate: 'true' }, {}]) {
		expect(() => createOidcClient(policy as never)).toThrow(
			'OIDC requires an explicit valid network policy.',
		);
	}

	const policy = { production: true, allowPrivate: false };

	const client = createOidcClient(policy);

	policy.production = false;
	policy.allowPrivate = true;
	expect(client.fetchOptions('http://127.0.0.1/token')).toMatchObject({
		production: true,
		allowHttp: false,
		allowPrivate: false,
	});
});

test('OIDC discovery rejects malformed endpoints and exposes an immutable validated cache entry', async () => {
	const originalFetch = globalThis.fetch;

	const issuer = 'https://issuer.example.test';

	const valid = {
		issuer,
		authorization_endpoint: `${issuer}/authorize`,
		token_endpoint: `${issuer}/token`,
		jwks_uri: `${issuer}/jwks`,
	};

	lookup = async () => [{ address: '1.1.1.1', family: 4 }];
	try {
		for (const document of [
			null,
			[],
			{},
			{ ...valid, authorization_endpoint: undefined },
			{ ...valid, token_endpoint: ' ' },
			{ ...valid, jwks_uri: 7 },
		]) {
			globalThis.fetch = mock(async () => Response.json(document)) as unknown as typeof fetch;
			await expect(
				createOidcClient({ production: true, lookup }).loadDiscovery(issuer),
			).rejects.toThrow('OIDC discovery document did not include');
		}

		// A well-formed document must still declare exactly the configured issuer.
		for (const declared of [undefined, `${issuer}/`, 'https://other.example.test']) {
			globalThis.fetch = mock(async () =>
				Response.json({ ...valid, issuer: declared }),
			) as unknown as typeof fetch;
			await expect(
				createOidcClient({ production: true, lookup }).loadDiscovery(issuer),
			).rejects.toThrow('OIDC discovery issuer does not match the configured issuer.');
		}

		let requests = 0;

		globalThis.fetch = mock(async () => {
			requests++;

			// Each document declares the issuer it was fetched for: the bare one, then the one with a slash.
			return Response.json({
				...valid,
				issuer: requests === 1 ? issuer : `${issuer}/`,
				token_endpoint: `  ${valid.token_endpoint}  `,
			});
		}) as unknown as typeof fetch;
		const client = createOidcClient({ production: true, lookup });

		const discovery = await client.loadDiscovery(issuer);

		expect(discovery.token_endpoint).toBe(valid.token_endpoint);
		expect(Object.isFrozen(discovery)).toBe(true);
		expect(
			Reflect.set(discovery, 'authorization_endpoint', 'https://attacker.test/authorize'),
		).toBe(false);
		const withSlash = await client.loadDiscovery(`${issuer}/`);

		expect(withSlash).not.toBe(discovery);
		expect(await client.loadDiscovery(`${issuer}/`)).toBe(withSlash);
		expect((await client.loadDiscovery(issuer)).authorization_endpoint).toBe(
			valid.authorization_endpoint,
		);
		expect(requests).toBe(2);
	} finally {
		globalThis.fetch = originalFetch;
		lookup = undefined;
	}
});
