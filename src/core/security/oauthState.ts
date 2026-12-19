import {
	createCipheriv,
	createDecipheriv,
	createHmac,
	randomBytes,
	timingSafeEqual,
} from 'node:crypto';

import { readRequestCookie } from '../http/cookies';
import { isProductionEnv } from '../runtime/appEnv';
import { requireConfiguredSecret, requireSigningKey } from '../runtime/appKeyPrefix';

import { browserCookieName, type Purpose, purposeKey } from './purposeKey';

const OAUTH_STATE_COOKIE = 'oauth_state';

const SAML_STATE_COOKIE = 'saml_state';

const OIDC_PKCE_COOKIE = 'oidc_pkce';

const OAUTH_PKCE_COOKIE = 'oauth_pkce';

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

const MAX_CLOCK_SKEW_MS = 60 * 1000;

/** A sealed PKCE cookie: OIDC also binds a nonce, plain OAuth 2.0 (GitHub) only the verifier. */
interface PkceCookieKind {
	readonly cookie: string;
	readonly purpose: Purpose;
	readonly aad: Buffer;
	readonly nonce: boolean;
	readonly label: string;
}

const OIDC_PKCE: PkceCookieKind = Object.freeze({
	cookie: OIDC_PKCE_COOKIE,
	purpose: 'oidc-pkce',
	aad: Buffer.from('strata:oidc-pkce:v1'),
	nonce: true,
	label: 'OIDC',
});

const OAUTH_PKCE: PkceCookieKind = Object.freeze({
	cookie: OAUTH_PKCE_COOKIE,
	purpose: 'oauth-pkce',
	aad: Buffer.from('strata:oauth-pkce:v1'),
	nonce: false,
	label: 'OAuth',
});

const IV_LENGTH = 12;

const TAG_LENGTH = 16;

interface OAuthStateOptions {
	readonly secret: string;
	readonly production: boolean;
}

interface OidcPkceSeal {
	state: string;
	nonce: string;
	/** RFC 7636: 43–128 unreserved ASCII characters. */
	codeVerifier: string;
}

type OAuthPkceSeal = Omit<OidcPkceSeal, 'nonce'>;

type StatePurpose = 'oauth-state' | 'saml-state';

/** Explicit options must carry a real key; omitted options resolve bootstrap configuration. */
function oauthStateKey(options?: OAuthStateOptions): string {
	return options
		? requireSigningKey(options.secret, 'OAuth state')
		: requireConfiguredSecret(['OAUTH_STATE_SECRET', 'SESSION_SECRET'], 'oauth-state-secret');
}

function production(options?: OAuthStateOptions): boolean {
	return options?.production ?? isProductionEnv();
}

function cookieName(name: string, options?: OAuthStateOptions): string {
	return browserCookieName(name, production(options));
}

/** Our values use only URL-safe characters. Do not accept alternate percent encodings or duplicates. */
function readStateCookie(request: Request, name: string): string | null {
	const header = request.headers.get('cookie');

	if (!header) {
		return readRequestCookie(request, name);
	}

	const values = header.split(';').flatMap((part) => {
		const separator = part.indexOf('=');

		return separator >= 0 && part.slice(0, separator).trim() === name
			? [part.slice(separator + 1).trim()]
			: [];
	});

	const value = values[0];

	return values.length === 1 && value && value.length <= 4096 && encodeURIComponent(value) === value
		? value
		: null;
}

function validLifetime(iat: unknown, exp: unknown, now = Date.now()): boolean {
	return (
		typeof iat === 'number' &&
		Number.isSafeInteger(iat) &&
		iat > 0 &&
		typeof exp === 'number' &&
		Number.isSafeInteger(exp) &&
		exp === iat + OAUTH_STATE_TTL_MS &&
		iat <= now + MAX_CLOCK_SKEW_MS &&
		now < exp
	);
}

function signState(
	state: string,
	issuedAt: number,
	purpose: StatePurpose,
	options?: OAuthStateOptions,
): string {
	const payload = `${state}.${issuedAt}`;

	const signature = createHmac('sha256', purposeKey(oauthStateKey(options), purpose))
		.update(payload)
		.digest('hex');

	return `${payload}.${signature}`;
}

function verifySignedState(
	value: string,
	purpose: StatePurpose,
	options?: OAuthStateOptions,
): boolean {
	if (value.length > 160) {
		return false;
	}

	const parts = value.split('.');

	if (parts.length !== 3) {
		return false;
	}

	const [nonce, issuedAtRaw, signature] = parts;

	if (
		!nonce ||
		!/^[0-9a-f]{48}$/.test(nonce) ||
		!issuedAtRaw ||
		!/^[1-9][0-9]*$/.test(issuedAtRaw) ||
		!signature ||
		!/^[0-9a-f]{64}$/.test(signature)
	) {
		return false;
	}

	const issuedAt = Number(issuedAtRaw);

	if (!validLifetime(issuedAt, issuedAt + OAUTH_STATE_TTL_MS)) {
		return false;
	}

	const expected = createHmac('sha256', purposeKey(oauthStateKey(options), purpose))
		.update(`${nonce}.${issuedAtRaw}`)
		.digest();

	return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

/** Validate the OAuth signature and lifetime; browser binding must be supplied separately. */
function verifySignedOAuthStateValue(value: string, options?: OAuthStateOptions): boolean {
	return verifySignedState(value, 'oauth-state', options);
}

function createState(purpose: StatePurpose, options?: OAuthStateOptions): { state: string } {
	return { state: signState(randomBytes(24).toString('hex'), Date.now(), purpose, options) };
}

function createOAuthState(options?: OAuthStateOptions): { state: string } {
	return createState('oauth-state', options);
}

function createOAuthStateCookie(options?: OAuthStateOptions): { state: string; cookie: string } {
	const { state } = createOAuthState(options);

	return {
		state,
		cookie: `${cookieName(OAUTH_STATE_COOKIE, options)}=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${production(options) ? '; Secure' : ''}`,
	};
}

/** Require signed state to match the initiating browser's OAuth state cookie. */
function verifyOAuthState(
	request: Request,
	returnedState: string | null,
	options?: OAuthStateOptions,
): boolean {
	return verifyBrowserState(request, returnedState, OAUTH_STATE_COOKIE, 'oauth-state', options);
}

function verifyBrowserState(
	request: Request,
	returnedState: string | null,
	name: string,
	purpose: StatePurpose,
	options?: OAuthStateOptions,
): boolean {
	if (!returnedState || returnedState.length > 160) {
		return false;
	}

	const cookie = readStateCookie(request, cookieName(name, options));

	if (!cookie || cookie.length > 160) {
		return false;
	}

	const expected = Buffer.from(cookie);

	const actual = Buffer.from(returnedState);

	return (
		expected.length === actual.length &&
		timingSafeEqual(expected, actual) &&
		verifySignedState(returnedState, purpose, options)
	);
}

/** Short RelayState and one signed host-only cookie per browser flow. */
function createSamlStateCookie(options?: OAuthStateOptions): { state: string; cookie: string } {
	const state = randomBytes(24).toString('hex');

	const name = cookieName(`${SAML_STATE_COOKIE}_${state}`, options);

	const proof = signState(state, Date.now(), 'saml-state', options);

	return {
		state,
		cookie: `${name}=${proof}; Path=/; HttpOnly; SameSite=None; Max-Age=600; Secure`,
	};
}

function verifySamlState(
	request: Request,
	returnedState: string | null,
	options?: OAuthStateOptions,
): boolean {
	if (!returnedState || !/^[0-9a-f]{48}$/u.test(returnedState)) {
		return false;
	}

	const proof = readStateCookie(
		request,
		cookieName(`${SAML_STATE_COOKIE}_${returnedState}`, options),
	);

	return Boolean(
		proof?.startsWith(`${returnedState}.`) && verifySignedState(proof, 'saml-state', options),
	);
}

function clearSamlStateCookie(state: string, options?: OAuthStateOptions): string | undefined {
	if (!/^[0-9a-f]{48}$/u.test(state)) {
		return undefined;
	}

	return `${cookieName(`${SAML_STATE_COOKIE}_${state}`, options)}=; Path=/; HttpOnly; SameSite=None; Max-Age=0; Secure`;
}

function clearOAuthStateCookie(options?: OAuthStateOptions): string {
	return `${cookieName(OAUTH_STATE_COOKIE, options)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${production(options) ? '; Secure' : ''}`;
}

function oauthCookieSuffix(options?: OAuthStateOptions): string {
	return `Path=/; HttpOnly; SameSite=Lax${production(options) ? '; Secure' : ''}`;
}

function validState(value: unknown): value is string {
	return typeof value === 'string' && /^[A-Za-z0-9._~-]{1,512}$/.test(value);
}

function validPkceValues(
	kind: PkceCookieKind,
	state: unknown,
	nonce: unknown,
	codeVerifier: unknown,
): boolean {
	return (
		validState(state) &&
		(!kind.nonce || (typeof nonce === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(nonce))) &&
		typeof codeVerifier === 'string' &&
		/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)
	);
}

function sealPkceCookie(
	kind: PkceCookieKind,
	payload: { state: string; nonce?: string; codeVerifier: string },
	options?: OAuthStateOptions,
): string {
	if (!validPkceValues(kind, payload.state, payload.nonce, payload.codeVerifier)) {
		throw new TypeError(`Invalid ${kind.label} PKCE payload.`);
	}

	const iat = Date.now();

	const iv = randomBytes(IV_LENGTH);

	const cipher = createCipheriv(
		'aes-256-gcm',
		purposeKey(oauthStateKey(options), kind.purpose),
		iv,
		{
			authTagLength: TAG_LENGTH,
		},
	);

	cipher.setAAD(kind.aad);
	const ciphertext = Buffer.concat([
		cipher.update(
			JSON.stringify({
				state: payload.state,
				...(kind.nonce ? { nonce: payload.nonce } : {}),
				codeVerifier: payload.codeVerifier,
				iat,
				exp: iat + OAUTH_STATE_TTL_MS,
			}),
			'utf8',
		),
		cipher.final(),
	]);

	const body = Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString('base64url');

	return `${cookieName(kind.cookie, options)}=v1.${body}; ${oauthCookieSuffix(options)}; Max-Age=600`;
}

function clearPkceCookie(kind: PkceCookieKind, options?: OAuthStateOptions): string {
	return `${cookieName(kind.cookie, options)}=; ${oauthCookieSuffix(options)}; Max-Age=0`;
}

function readPkceCookie(
	kind: PkceCookieKind,
	request: Request,
	returnedState: string | null,
	options?: OAuthStateOptions,
): { nonce: string; codeVerifier: string } | null {
	if (!validState(returnedState)) {
		return null;
	}

	const value = readStateCookie(request, cookieName(kind.cookie, options));

	return value ? unsealPkceValue(kind, value, returnedState, options) : null;
}

function unsealPkceValue(
	kind: PkceCookieKind,
	value: string,
	returnedState: string,
	options?: OAuthStateOptions,
): { nonce: string; codeVerifier: string } | null {
	if (value.length > 4096 || !/^v1\.[A-Za-z0-9_-]+$/.test(value)) {
		return null;
	}

	const encoded = value.slice(3);

	const body = Buffer.from(encoded, 'base64url');

	if (body.length < IV_LENGTH + TAG_LENGTH || body.toString('base64url') !== encoded) {
		return null;
	}

	// Resolve configuration outside the catch: a missing application key is a boot error.
	const key = purposeKey(oauthStateKey(options), kind.purpose);

	let parsed: unknown;

	try {
		const decipher = createDecipheriv('aes-256-gcm', key, body.subarray(0, IV_LENGTH), {
			authTagLength: TAG_LENGTH,
		});

		decipher.setAAD(kind.aad);
		decipher.setAuthTag(body.subarray(body.length - TAG_LENGTH));
		const plaintext = Buffer.concat([
			decipher.update(body.subarray(IV_LENGTH, body.length - TAG_LENGTH)),
			decipher.final(),
		]);

		parsed = JSON.parse(plaintext.toString('utf8'));
	} catch {
		return null;
	}

	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return null;
	}

	const payload: Record<string, unknown> = Object.fromEntries(Object.entries(parsed));

	const fields = kind.nonce
		? ['state', 'nonce', 'codeVerifier', 'iat', 'exp']
		: ['state', 'codeVerifier', 'iat', 'exp'];

	if (
		Object.keys(payload).length !== fields.length ||
		Object.keys(payload).some((key) => !fields.includes(key)) ||
		!validPkceValues(kind, payload.state, payload.nonce, payload.codeVerifier) ||
		!validLifetime(payload.iat, payload.exp)
	) {
		return null;
	}

	const state = typeof payload.state === 'string' ? payload.state : '';

	const nonce = typeof payload.nonce === 'string' ? payload.nonce : '';

	const codeVerifier = typeof payload.codeVerifier === 'string' ? payload.codeVerifier : '';

	const left = Buffer.from(state);

	const right = Buffer.from(returnedState);

	return left.length === right.length && timingSafeEqual(left, right)
		? { nonce, codeVerifier }
		: null;
}

function sealOidcPkceCookie(payload: OidcPkceSeal, options?: OAuthStateOptions): string {
	return sealPkceCookie(OIDC_PKCE, payload, options);
}

function clearOidcPkceCookie(options?: OAuthStateOptions): string {
	return clearPkceCookie(OIDC_PKCE, options);
}

function readOidcPkceCookie(
	request: Request,
	returnedState: string | null,
	options?: OAuthStateOptions,
): { nonce: string; codeVerifier: string } | null {
	return readPkceCookie(OIDC_PKCE, request, returnedState, options);
}

/**
 * OAuth 2.0 PKCE (RFC 7636) for providers without OIDC, such as GitHub: an encrypted HttpOnly
 * `oauth_pkce` cookie holds the signed state and the code verifier for ten minutes. Reading it
 * also binds the returned state to the browser that started the flow.
 */
function sealOAuthPkceCookie(payload: OAuthPkceSeal, options?: OAuthStateOptions): string {
	return sealPkceCookie(OAUTH_PKCE, payload, options);
}

function clearOAuthPkceCookie(options?: OAuthStateOptions): string {
	return clearPkceCookie(OAUTH_PKCE, options);
}

function readOAuthPkceCookie(
	request: Request,
	returnedState: string | null,
	options?: OAuthStateOptions,
): { codeVerifier: string } | null {
	const sealed = readPkceCookie(OAUTH_PKCE, request, returnedState, options);

	return sealed ? { codeVerifier: sealed.codeVerifier } : null;
}

export type { OAuthPkceSeal, OAuthStateOptions, OidcPkceSeal };
export {
	clearOAuthPkceCookie,
	clearOAuthStateCookie,
	clearOidcPkceCookie,
	clearSamlStateCookie,
	createOAuthState,
	createOAuthStateCookie,
	createSamlStateCookie,
	OAUTH_PKCE_COOKIE,
	OAUTH_STATE_COOKIE,
	OIDC_PKCE_COOKIE,
	readOAuthPkceCookie,
	readOidcPkceCookie,
	SAML_STATE_COOKIE,
	sealOAuthPkceCookie,
	sealOidcPkceCookie,
	verifyOAuthState,
	verifySamlState,
	verifySignedOAuthStateValue,
};
