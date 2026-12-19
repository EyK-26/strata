import { describe, expect, test } from 'bun:test';
import { createCipheriv, createHmac, randomBytes } from 'node:crypto';

import {
	clearOAuthPkceCookie,
	clearOAuthStateCookie,
	clearOidcPkceCookie,
	clearSamlStateCookie,
	createOAuthStateCookie,
	createSamlStateCookie,
	readOAuthPkceCookie,
	readOidcPkceCookie,
	sealOAuthPkceCookie,
	sealOidcPkceCookie,
	verifyOAuthState,
	verifySamlState,
	verifySignedOAuthStateValue,
} from '@getstrata/core/security/oauthState';

import { purposeKey } from '../../src/core/security/purposeKey';

const options = { secret: 'browser-state-test-secret-at-least-32-characters', production: false };

const verifier = 'v'.repeat(43);

const handshake = { state: 'bound-state', nonce: 'nonce-1', codeVerifier: verifier };

const lifetime = 10 * 60 * 1000;

function request(cookie = ''): Request {
	return new Request('https://example.test/auth/callback', { headers: { cookie } });
}

function pair(cookie: string): string {
	return cookie.split(';')[0] ?? '';
}

function at<T>(now: number, run: () => T): T {
	const originalNow = Date.now;

	Date.now = () => now;
	try {
		return run();
	} finally {
		Date.now = originalNow;
	}
}

/** Seal arbitrary plaintext so malformed-payload tests reach validation after GCM authentication. */
function sealedPlaintext(
	plaintext: string,
	purpose: 'oauth-state' | 'saml-state' | 'oidc-pkce' | 'oauth-pkce' = 'oidc-pkce',
	aad = 'strata:oidc-pkce:v1',
	cookieName = 'oidc_pkce',
): string {
	const iv = randomBytes(12);

	const cipher = createCipheriv('aes-256-gcm', purposeKey(options.secret, purpose), iv, {
		authTagLength: 16,
	});

	cipher.setAAD(Buffer.from(aad));
	const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);

	return `${cookieName}=v1.${Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString('base64url')}`;
}

function sealedPayload(payload: unknown): string {
	return sealedPlaintext(JSON.stringify(payload));
}

describe('oauth browser state', () => {
	test('signature verification alone does not establish browser binding', () => {
		const issued = createOAuthStateCookie(options);

		const other = createOAuthStateCookie(options);

		expect(verifySignedOAuthStateValue(issued.state, options)).toBe(true);
		expect(verifySignedOAuthStateValue('wrong-state', options)).toBe(false);
		expect(verifySignedOAuthStateValue('x'.repeat(161), options)).toBe(false);
		expect(verifyOAuthState(request(), issued.state, options)).toBe(false);
		expect(verifyOAuthState(request(pair(other.cookie)), issued.state, options)).toBe(false);
		expect(verifyOAuthState(request(pair(issued.cookie)), issued.state, options)).toBe(true);
		expect(verifyOAuthState(request(pair(issued.cookie)), null, options)).toBe(false);
		expect(verifyOAuthState(request(pair(issued.cookie)), '   ', options)).toBe(false);
		expect(verifyOAuthState(request(pair(issued.cookie)), ` ${issued.state} `, options)).toBe(
			false,
		);
	});

	test('OAuth and SAML signatures cannot be substituted even with renamed matching cookies', () => {
		const oauth = createOAuthStateCookie(options);

		const saml = createSamlStateCookie(options);

		expect(verifySamlState(request(pair(saml.cookie)), saml.state, options)).toBe(true);
		expect(verifySignedOAuthStateValue(saml.state, options)).toBe(false);
		expect(verifyOAuthState(request(`oauth_state=${saml.state}`), saml.state, options)).toBe(false);
		expect(verifySamlState(request(`saml_state=${oauth.state}`), oauth.state, options)).toBe(false);
		expect(saml.cookie).toContain('SameSite=None; Max-Age=600; Secure');
		const second = createSamlStateCookie(options);

		const concurrent = request(`${pair(saml.cookie)}; ${pair(second.cookie)}`);

		expect(verifySamlState(concurrent, saml.state, options)).toBe(true);
		expect(verifySamlState(concurrent, second.state, options)).toBe(true);
		expect(verifySamlState(request(pair(second.cookie)), saml.state, options)).toBe(false);
		expect(clearSamlStateCookie(saml.state, options)).toContain('SameSite=None; Max-Age=0; Secure');
	});

	test('rejects genuinely signed noncanonical, future and expired state values', () => {
		const now = 1_800_000_000_000;

		at(now, () => {
			const nonce = 'a'.repeat(48);

			const signed = (issuedAt: string, value = nonce) => {
				const body = `${value}.${issuedAt}`;

				const signature = createHmac('sha256', purposeKey(options.secret, 'oauth-state'))
					.update(body)
					.digest('hex');

				return `${body}.${signature}`;
			};

			const valid = signed(String(now));

			const legacy = createHmac('sha256', options.secret).update(`${nonce}.${now}`).digest('hex');

			expect(verifySignedOAuthStateValue(valid, options)).toBe(true);
			expect(verifySignedOAuthStateValue(signed(String(now + 60_000)), options)).toBe(true);
			for (const invalid of [
				`${nonce}.${now}.${legacy}`,
				'abc.def.ghi',
				'only.two',
				`${valid}.extra`,
				`${valid}x`,
				valid.replace(`.${now}.`, `.${now}junk.`),
				valid.replace(`.${now}.`, `.0${now}.`),
				valid.replace(`.${now}.`, `.${now}e0.`),
				valid.slice(0, -64) + valid.slice(-64).toUpperCase(),
				signed(String(now), nonce.toUpperCase()),
				valid.toUpperCase(),
				signed(String(now), ''),
				signed(String(now), 'b'.repeat(47)),
				signed('notanumber'),
				signed(`${now}junk`),
				signed(`0${now}`),
				signed(`${now}.5`),
				signed('-1'),
				signed('Infinity'),
				signed('9007199254740992'),
				signed(String(now + 60_001)),
				signed(String(now - lifetime)),
				`${nonce}.${now}.${'0'.repeat(64)}`,
			]) {
				expect(verifySignedOAuthStateValue(invalid, options)).toBe(false);
				expect(verifyOAuthState(request(`oauth_state=${invalid}`), invalid, options)).toBe(false);
			}
		});
	});

	test('state expiry and SAML expiry reject at the boundary', () => {
		const now = 1_800_000_000_000;

		const oauth = at(now, () => createOAuthStateCookie(options));

		const saml = at(now, () => createSamlStateCookie(options));

		at(now + lifetime - 1, () => {
			expect(verifyOAuthState(request(pair(oauth.cookie)), oauth.state, options)).toBe(true);
			expect(verifySamlState(request(pair(saml.cookie)), saml.state, options)).toBe(true);
		});
		at(now + lifetime, () => {
			expect(verifyOAuthState(request(pair(oauth.cookie)), oauth.state, options)).toBe(false);
			expect(verifySamlState(request(pair(saml.cookie)), saml.state, options)).toBe(false);
		});
	});

	test('production issue, read and clear agree on host-only names without unprefixed fallback', () => {
		for (const production of [false, true]) {
			const settings = { ...options, production };

			const prefix = production ? '__Host-' : '';

			const oauth = createOAuthStateCookie(settings);

			const saml = createSamlStateCookie(settings);

			const pkce = sealOidcPkceCookie(handshake, settings);

			for (const [cookie, cleared, name] of [
				[oauth.cookie, clearOAuthStateCookie(settings), 'oauth_state'],
				[saml.cookie, clearSamlStateCookie(saml.state, settings) ?? '', `saml_state_${saml.state}`],
				[pkce, clearOidcPkceCookie(settings), 'oidc_pkce'],
			] as const) {
				expect(cookie.startsWith(`${prefix}${name}=`)).toBe(true);
				expect(cleared.startsWith(`${prefix}${name}=;`)).toBe(true);
				expect(cookie).toContain('Path=/; HttpOnly;');
				expect(cookie).not.toContain('Domain=');
				expect(cleared).toContain('Max-Age=0');

				if (production || name.startsWith('saml_state_')) {
					expect(cookie).toContain('; Secure');
					expect(cleared).toContain('; Secure');
				} else {
					expect(cookie).not.toContain('; Secure');
					expect(cleared).not.toContain('; Secure');
				}
			}

			expect(verifyOAuthState(request(pair(oauth.cookie)), oauth.state, settings)).toBe(true);
			expect(verifySamlState(request(pair(saml.cookie)), saml.state, settings)).toBe(true);
			expect(readOidcPkceCookie(request(pair(pkce)), handshake.state, settings)).toEqual({
				nonce: handshake.nonce,
				codeVerifier: verifier,
			});
			const otherMode = { ...settings, production: !production };

			expect(verifyOAuthState(request(pair(oauth.cookie)), oauth.state, otherMode)).toBe(false);
			expect(verifySamlState(request(pair(saml.cookie)), saml.state, otherMode)).toBe(false);
			expect(readOidcPkceCookie(request(pair(pkce)), handshake.state, otherMode)).toBeNull();
		}
	});

	test('SAML state cleanup requires the exact canonical RelayState before setting a cookie', () => {
		const { state } = createSamlStateCookie(options);

		for (const value of ['', `${state}0`, 'A'.repeat(48), `${state}; Path=/other`]) {
			expect(clearSamlStateCookie(value, options)).toBeUndefined();
		}

		expect(clearSamlStateCookie(state, options)).toBe(
			`saml_state_${state}=; Path=/; HttpOnly; SameSite=None; Max-Age=0; Secure`,
		);
	});

	test('optional ambient configuration still issues and clears production names consistently', () => {
		const appEnv = process.env.APP_ENV;

		const secret = process.env.OAUTH_STATE_SECRET;

		process.env.APP_ENV = 'production';
		process.env.OAUTH_STATE_SECRET = options.secret;
		try {
			const oauth = createOAuthStateCookie();

			expect(oauth.cookie.startsWith('__Host-oauth_state=')).toBe(true);
			expect(verifyOAuthState(request(pair(oauth.cookie)), oauth.state)).toBe(true);
			expect(clearOAuthStateCookie().startsWith('__Host-oauth_state=')).toBe(true);
			const saml = createSamlStateCookie();

			expect(clearSamlStateCookie(saml.state)).toStartWith(`__Host-saml_state_${saml.state}=;`);
			expect(sealOidcPkceCookie(handshake).startsWith('__Host-oidc_pkce=')).toBe(true);
			expect(clearOidcPkceCookie().startsWith('__Host-oidc_pkce=')).toBe(true);
		} finally {
			if (appEnv === undefined) {
				delete process.env.APP_ENV;
			} else {
				process.env.APP_ENV = appEnv;
			}

			if (secret === undefined) {
				delete process.env.OAUTH_STATE_SECRET;
			} else {
				process.env.OAUTH_STATE_SECRET = secret;
			}
		}
	});

	test('PKCE is confidential, randomized, browser-bound and scoped to the application key', () => {
		const first = sealOidcPkceCookie(handshake, options);

		const second = sealOidcPkceCookie(handshake, options);

		expect(first).not.toBe(second);
		expect(first).toContain('HttpOnly');
		const encoded = pair(first).split('=')[1]?.slice(3) ?? '';

		const decoded = Buffer.from(encoded, 'base64url').toString('utf8');

		for (const secret of [handshake.state, handshake.nonce, verifier]) {
			expect(first).not.toContain(secret);
			expect(decoded).not.toContain(secret);
		}

		expect(
			readOidcPkceCookie(request(`other=1; ${pair(first)}`), handshake.state, options),
		).toEqual({ nonce: handshake.nonce, codeVerifier: verifier });
		expect(readOidcPkceCookie(request(pair(first)), 'other-state', options)).toBeNull();
		expect(readOidcPkceCookie(request(pair(first)), null, options)).toBeNull();
		expect(readOidcPkceCookie(request(pair(first)), ` ${handshake.state} `, options)).toBeNull();
		expect(
			readOidcPkceCookie(request(pair(first)), handshake.state, {
				...options,
				secret: 'different-application-secret-at-least-32-characters',
			}),
		).toBeNull();
	});

	test('PKCE authenticates the nonce, ciphertext, full tag and envelope version', () => {
		const cookie = pair(sealOidcPkceCookie(handshake, options));

		const encoded = cookie.split('=')[1]?.slice(3) ?? '';

		const body = Buffer.from(encoded, 'base64url');

		for (const offset of [0, 12, body.length - 1]) {
			const changed = Buffer.from(body);

			changed[offset] = (changed[offset] ?? 0) ^ 1;
			expect(
				readOidcPkceCookie(
					request(`oidc_pkce=v1.${changed.toString('base64url')}`),
					handshake.state,
					options,
				),
			).toBeNull();
		}

		const legacyBody = Buffer.from(JSON.stringify({ ...handshake, iat: Date.now() })).toString(
			'base64url',
		);

		const legacySignature = createHmac('sha256', options.secret)
			.update(legacyBody)
			.digest('base64url');

		for (const invalid of [
			`oidc_pkce=${legacyBody}.${legacySignature}`,
			'',
			'other=1',
			'oidc_pkce=%',
			'oidc_pkce=nodot',
			'oidc_pkce=e30.signature', // The old readable signed JSON format is never accepted.
			cookie.replace('v1.', 'v2.'),
			`${cookie}=`,
			`${cookie}.extra`,
			`oidc_pkce=v1.${body.subarray(0, 27).toString('base64url')}`,
			`oidc_pkce=v1.${body.subarray(0, body.length - 1).toString('base64url')}`,
			cookie.replace('v1.', '%761.'),
			`${cookie}; ${cookie}`,
		]) {
			expect(readOidcPkceCookie(request(invalid), handshake.state, options)).toBeNull();
		}
	});

	test('PKCE rejects noncanonical base64url pad bits even with an otherwise valid GCM envelope', () => {
		const iat = Date.now();

		const payload = { ...handshake, iat, exp: iat + lifetime };

		let cookie = sealedPayload(payload);

		while ((cookie.split('v1.')[1]?.length ?? 0) % 4 === 0) {
			payload.nonce += 'x';
			cookie = sealedPayload(payload);
		}

		const encoded = cookie.split('v1.')[1] ?? '';

		const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

		const last = alphabet.indexOf(encoded.at(-1) ?? '');

		const alternate = encoded.slice(0, -1) + alphabet[last ^ 1];

		expect(Buffer.from(alternate, 'base64url').equals(Buffer.from(encoded, 'base64url'))).toBe(
			true,
		);
		expect(
			readOidcPkceCookie(request(`oidc_pkce=v1.${alternate}`), handshake.state, options),
		).toBeNull();
	});

	test('PKCE rejects genuinely sealed malformed payloads, invalid times and schema violations', () => {
		const now = 1_800_000_000_000;

		at(now, () => {
			const payload = { ...handshake, iat: now, exp: now + lifetime };

			expect(readOidcPkceCookie(request(sealedPayload(payload)), handshake.state, options)).toEqual(
				{ nonce: handshake.nonce, codeVerifier: verifier },
			);
			for (const invalid of [
				sealedPlaintext('not-json'),
				sealedPlaintext(JSON.stringify(payload), 'oauth-state'),
				sealedPlaintext(JSON.stringify(payload), 'saml-state'),
				sealedPlaintext(JSON.stringify(payload), 'oidc-pkce', 'different-aad'),
				...[
					null,
					[],
					false,
					'string',
					{},
					{ ...payload, extra: true },
					{ ...payload, state: 'wrong-state' },
					{ ...payload, state: 1 },
					{ ...payload, nonce: '' },
					{ ...payload, nonce: ' ' },
					{ ...payload, nonce: 1 },
					{ ...payload, codeVerifier: '' },
					{ ...payload, codeVerifier: 'short' },
					{ ...payload, codeVerifier: 'v'.repeat(129) },
					{ ...payload, codeVerifier: '!'.repeat(43) },
					{ ...payload, iat: String(now) },
					{ ...payload, iat: null },
					{ ...payload, iat: now + 0.5 },
					{ ...payload, exp: now + lifetime + 1 },
					{ ...payload, exp: undefined },
					{ ...payload, exp: String(now + lifetime) },
					{ ...payload, iat: now + 60_001, exp: now + 60_001 + lifetime },
					{ ...payload, iat: now - lifetime, exp: now },
				].map(sealedPayload),
			]) {
				expect(readOidcPkceCookie(request(invalid), handshake.state, options)).toBeNull();
			}
		});
	});

	test('PKCE expires at its deadline and issue validates state, nonce and RFC 7636 verifier shape', () => {
		const now = 1_800_000_000_000;

		const cookie = at(now, () => sealOidcPkceCookie(handshake, options));

		at(now + lifetime - 1, () => {
			expect(readOidcPkceCookie(request(pair(cookie)), handshake.state, options)).not.toBeNull();
		});
		at(now + lifetime, () => {
			expect(readOidcPkceCookie(request(pair(cookie)), handshake.state, options)).toBeNull();
		});
		for (const payload of [
			{ ...handshake, state: '' },
			{ ...handshake, state: ' bad state ' },
			{ ...handshake, nonce: '' },
			{ ...handshake, nonce: 'bad nonce' },
			{ ...handshake, codeVerifier: 'short' },
		]) {
			expect(() => sealOidcPkceCookie(payload, options)).toThrow('Invalid OIDC PKCE payload.');
		}
	});

	test('OAuth PKCE seals only state and verifier, under its own cookie, key and AAD', () => {
		const github = { state: handshake.state, codeVerifier: verifier };

		const cookie = sealOAuthPkceCookie(github, options);

		expect(pair(cookie).startsWith('oauth_pkce=v1.')).toBe(true);
		expect(cookie).toContain('HttpOnly');
		expect(cookie).toContain('Max-Age=600');
		expect(cookie).not.toContain(verifier);
		expect(readOAuthPkceCookie(request(pair(cookie)), handshake.state, options)).toEqual({
			codeVerifier: verifier,
		});
		expect(readOAuthPkceCookie(request(pair(cookie)), 'other-state', options)).toBeNull();
		expect(readOAuthPkceCookie(request(pair(cookie)), null, options)).toBeNull();
		expect(readOAuthPkceCookie(request(''), handshake.state, options)).toBeNull();
		expect(clearOAuthPkceCookie(options)).toContain('oauth_pkce=;');
		expect(clearOAuthPkceCookie(options)).toContain('Max-Age=0');

		// An OIDC cookie value cannot stand in for the OAuth one, nor the reverse.
		const oidcValue = pair(sealOidcPkceCookie(handshake, options)).split('=')[1] ?? '';

		const oauthValue = pair(cookie).split('=')[1] ?? '';

		expect(
			readOAuthPkceCookie(request(`oauth_pkce=${oidcValue}`), handshake.state, options),
		).toBeNull();
		expect(
			readOidcPkceCookie(request(`oidc_pkce=${oauthValue}`), handshake.state, options),
		).toBeNull();

		const now = 1_800_000_000_000;

		at(now, () => {
			const payload = { ...github, iat: now, exp: now + lifetime };

			const sealed = (value: unknown, aad = 'strata:oauth-pkce:v1') =>
				sealedPlaintext(JSON.stringify(value), 'oauth-pkce', aad, 'oauth_pkce');

			expect(readOAuthPkceCookie(request(sealed(payload)), handshake.state, options)).toEqual({
				codeVerifier: verifier,
			});
			for (const invalid of [
				sealed(payload, 'strata:oidc-pkce:v1'),
				sealed({ ...payload, nonce: handshake.nonce }),
				sealed({ ...payload, codeVerifier: 'short' }),
				sealed({ ...payload, exp: now }),
			]) {
				expect(readOAuthPkceCookie(request(invalid), handshake.state, options)).toBeNull();
			}
		});
		for (const payload of [
			{ ...github, state: '' },
			{ ...github, codeVerifier: 'short' },
		]) {
			expect(() => sealOAuthPkceCookie(payload, options)).toThrow('Invalid OAuth PKCE payload.');
		}
	});

	test('noncanonical cookie encodings and duplicate state cookies fail closed', () => {
		const oauth = createOAuthStateCookie(options);

		const saml = createSamlStateCookie(options);

		for (const [issued, verify] of [
			[oauth, verifyOAuthState],
			[saml, verifySamlState],
		] as const) {
			const cookie = pair(issued.cookie);

			const separator = cookie.indexOf('=');

			const encoded =
				cookie.slice(0, separator + 1) +
				`%${issued.state.charCodeAt(0).toString(16)}` +
				issued.state.slice(1);

			expect(verify(request(encoded), issued.state, options)).toBe(false);
			expect(verify(request(`${cookie}; ${cookie}`), issued.state, options)).toBe(false);
		}
	});
});
