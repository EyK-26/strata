import { constants, createHash, createPublicKey, createVerify, type KeyObject } from 'node:crypto';

import { safeFetch } from '../../security/safeFetch';
import type { DnsLookup } from '../../security/safeUrl';
import { timingSafeCompareString } from '../../security/timingSafeCompare';
import { IdentityProviderError } from '../identityProviderError';

/** The claims of a verified ID token, as the issuer wrote them. */
interface IdTokenClaims {
	sub: string | number;
	exp?: number;
	nbf?: number;
	iat?: number;
	iss?: string;
	aud?: string | string[];
	[key: string]: unknown;
}

function decodeJsonSegment(value: string): unknown {
	try {
		return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
	} catch {
		return null;
	}
}

/** The header fields verifiers select on; a malformed header yields null. */
function decodeJwtHeader(segment: string): { alg: unknown; kid: unknown } | null {
	const header = decodeJsonSegment(segment);

	if (typeof header !== 'object' || header === null || Array.isArray(header)) {
		return null;
	}

	return {
		alg: 'alg' in header ? header.alg : undefined,
		kid: 'kid' in header ? header.kid : undefined,
	};
}

/**
 * Decode the claims of a token whose signature has already been verified. The subject must
 * be a string or number, so identity never derives from a coerced object or boolean. The
 * remaining claims are carried through as the issuer wrote them: IdTokenClaims types them
 * optimistically and every consumer coerces or rechecks them before use.
 */
function decodeJwtClaims(segment: string): IdTokenClaims | null {
	const claims = decodeJsonSegment(segment);

	if (
		typeof claims !== 'object' ||
		claims === null ||
		Array.isArray(claims) ||
		!('sub' in claims)
	) {
		return null;
	}

	if (typeof claims.sub !== 'string' && typeof claims.sub !== 'number') {
		return null;
	}

	return claims as IdTokenClaims;
}

interface OidcDiscovery {
	/** Identical to the configured issuer (OpenID Connect Discovery 1.0, section 4.3). */
	readonly issuer: string;
	readonly authorization_endpoint: string;
	readonly token_endpoint: string;
	readonly jwks_uri: string;
	readonly end_session_endpoint?: string;
}

const OIDC_ID_TOKEN_ALGORITHMS = ['RS256', 'PS256', 'ES256'] as const;

type OidcIdTokenAlgorithm = (typeof OIDC_ID_TOKEN_ALGORITHMS)[number];

function isOidcIdTokenAlgorithm(value: unknown): value is OidcIdTokenAlgorithm {
	return OIDC_ID_TOKEN_ALGORITHMS.some((algorithm) => algorithm === value);
}

interface JsonWebKeyLike {
	kty?: string;
	alg?: string;
	kid?: string;
	n?: string;
	e?: string;
	crv?: string;
	x?: string;
	y?: string;
}

const JWKS_TTL_MS = 60 * 60 * 1000;

/** Default allowance for clock skew between this server and the IdP on exp, nbf and iat. */
const DEFAULT_CLOCK_TOLERANCE_SECONDS = 60;

interface OidcNetworkPolicy {
	readonly lookup?: DnsLookup;
	readonly production: boolean;
	readonly allowPrivate?: boolean;
}

interface OidcClient {
	loadDiscovery(issuer: string): Promise<OidcDiscovery>;
	verifyIdToken(token: string, options: OidcVerificationOptions): Promise<IdTokenClaims>;
	fetchOptions(url: string): ReturnType<typeof oidcSafeFetchOptions>;
}

interface OidcState {
	readonly policy: OidcNetworkPolicy;
	readonly discoveryCache: Map<string, { discovery: OidcDiscovery; fetchedAt: number }>;
	readonly jwksCache: Map<string, { keys: JsonWebKeyLike[]; fetchedAt: number }>;
}

interface OidcVerificationOptions {
	issuer: string;
	clientId: string;
	nonce: string;
	jwksUri: string;
	algorithm?: OidcIdTokenAlgorithm;
	accessToken?: string;
	/** Allowed clock skew on exp, nbf and iat; defaults to 60 seconds. */
	clockToleranceSeconds?: number;
}

function createOidcClient(input: OidcNetworkPolicy = { production: true }): OidcClient {
	if (
		typeof input.production !== 'boolean' ||
		(input.lookup !== undefined && typeof input.lookup !== 'function') ||
		(input.allowPrivate !== undefined && typeof input.allowPrivate !== 'boolean')
	) {
		throw new TypeError('OIDC requires an explicit valid network policy.');
	}

	const state: OidcState = {
		policy: Object.freeze({ ...input }),
		discoveryCache: new Map(),
		jwksCache: new Map(),
	};

	return Object.freeze({
		loadDiscovery: (issuer: string) => loadOidcDiscovery(issuer, state),
		verifyIdToken: (token: string, options: OidcVerificationOptions) =>
			verifyOidcIdToken(token, options, state),
		fetchOptions: (url: string) => oidcSafeFetchOptions(url, state.policy),
	});
}

function oidcDiscoveryUrl(issuer: string): string {
	let url: URL;

	try {
		url = new URL(issuer);
	} catch {
		throw new TypeError('Invalid OIDC issuer URL.');
	}

	if (
		issuer.trim() !== issuer ||
		!['https:', 'http:'].includes(url.protocol) ||
		url.username ||
		url.password ||
		issuer.includes('?') ||
		issuer.includes('#')
	) {
		throw new TypeError('Invalid OIDC issuer URL.');
	}

	return `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
}

function oidcLoopbackHost(hostname: string): boolean {
	const host = hostname
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/gu, '');

	return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

/**
 * Loopback issuers work in local/dev without an extra flag. Other private hosts
 * require the captured allowPrivate policy. Production always blocks private hosts.
 */
function oidcOutboundAllowsPrivate(url: string, policy: OidcNetworkPolicy): boolean {
	if (policy.production) {
		return false;
	}

	if (policy.allowPrivate) {
		return true;
	}

	try {
		return oidcLoopbackHost(new URL(url).hostname);
	} catch {
		return false;
	}
}

function oidcSafeFetchOptions(
	url: string,
	policy: OidcNetworkPolicy,
): {
	production: boolean;
	allowHttp: boolean;
	allowPrivate: boolean;
	timeoutMs: number;
	maxRedirects: number;
	lookup?: DnsLookup;
} {
	return {
		lookup: policy.lookup,
		production: policy.production,
		allowHttp: !policy.production,
		allowPrivate: oidcOutboundAllowsPrivate(url, policy),
		timeoutMs: 10_000,
		maxRedirects: 0,
	};
}

async function fetchJson(url: string, state: OidcState): Promise<unknown> {
	const response = await safeFetch(
		url,
		{ headers: { accept: 'application/json' } },
		oidcSafeFetchOptions(url, state.policy),
	);

	return await response.json();
}

async function loadOidcDiscovery(issuer: string, state: OidcState): Promise<OidcDiscovery> {
	const key = issuer;

	const cached = state.discoveryCache.get(key);

	if (cached && Date.now() - cached.fetchedAt < JWKS_TTL_MS) {
		return cached.discovery;
	}

	const raw = await fetchJson(oidcDiscoveryUrl(issuer), state);

	const document: object = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

	const authorization_endpoint =
		'authorization_endpoint' in document ? document.authorization_endpoint : undefined;

	const token_endpoint = 'token_endpoint' in document ? document.token_endpoint : undefined;

	const jwks_uri = 'jwks_uri' in document ? document.jwks_uri : undefined;

	const declaredIssuer = 'issuer' in document ? document.issuer : undefined;

	const endSessionEndpoint =
		'end_session_endpoint' in document ? document.end_session_endpoint : undefined;

	if (
		typeof authorization_endpoint !== 'string' ||
		!authorization_endpoint.trim() ||
		typeof token_endpoint !== 'string' ||
		!token_endpoint.trim() ||
		typeof jwks_uri !== 'string' ||
		!jwks_uri.trim()
	) {
		throw new Error(
			'OIDC discovery document did not include authorization_endpoint, jwks_uri, and token_endpoint.',
		);
	}

	// OIDC Discovery 4.3: the document's issuer must be identical to the issuer it was fetched for.
	if (declaredIssuer !== issuer) {
		throw new IdentityProviderError(
			'provider-claims',
			'OIDC discovery issuer does not match the configured issuer.',
		);
	}

	// Public clients share this cache entry: retain only validated immutable strings.
	const discovery: OidcDiscovery = Object.freeze({
		issuer,
		authorization_endpoint: authorization_endpoint.trim(),
		token_endpoint: token_endpoint.trim(),
		jwks_uri: jwks_uri.trim(),
		...(typeof endSessionEndpoint === 'string' && endSessionEndpoint.trim()
			? { end_session_endpoint: endSessionEndpoint.trim() }
			: {}),
	});

	state.discoveryCache.set(key, { discovery, fetchedAt: Date.now() });

	return discovery;
}

async function loadOidcJwks(
	jwksUri: string,
	state: OidcState,
	options: { force?: boolean } = {},
): Promise<JsonWebKeyLike[]> {
	const cached = state.jwksCache.get(jwksUri);

	if (!options.force && cached && Date.now() - cached.fetchedAt < JWKS_TTL_MS) {
		return cached.keys;
	}

	const body = await fetchJson(jwksUri, state);

	const listed: unknown =
		typeof body === 'object' && body !== null && 'keys' in body ? body.keys : undefined;

	const keys = Array.isArray(listed) ? listed.flatMap(jsonWebKey) : [];

	if (keys.length === 0) {
		throw new IdentityProviderError(
			'provider-signature',
			'OIDC JWKS document did not include signing keys.',
		);
	}

	state.jwksCache.set(jwksUri, { keys, fetchedAt: Date.now() });

	return keys;
}

function stringField(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined;
}

/**
 * Keep only the string members a key is selected and built from; a non-object entry can
 * never verify a signature, so it is dropped rather than carried into the cache.
 */
function jsonWebKey(entry: unknown): JsonWebKeyLike[] {
	if (typeof entry !== 'object' || entry === null) {
		return [];
	}

	if (
		('use' in entry && entry.use !== 'sig') ||
		('key_ops' in entry && (!Array.isArray(entry.key_ops) || !entry.key_ops.includes('verify')))
	) {
		return [];
	}

	return [
		{
			kty: stringField('kty' in entry ? entry.kty : undefined),
			kid: stringField('kid' in entry ? entry.kid : undefined),
			alg: stringField('alg' in entry ? entry.alg : undefined),
			n: stringField('n' in entry ? entry.n : undefined),
			e: stringField('e' in entry ? entry.e : undefined),
			crv: stringField('crv' in entry ? entry.crv : undefined),
			x: stringField('x' in entry ? entry.x : undefined),
			y: stringField('y' in entry ? entry.y : undefined),
		},
	];
}

function publicKeyFromJwk(jwk: JsonWebKeyLike, algorithm: OidcIdTokenAlgorithm): KeyObject | null {
	if (jwk.alg !== undefined && jwk.alg !== algorithm) {
		return null;
	}

	if (algorithm === 'ES256') {
		if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
			return null;
		}

		return createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: jwk.crv, x: jwk.x, y: jwk.y } });
	}

	if (jwk.kty !== 'RSA' || !jwk.n || !jwk.e) {
		return null;
	}

	return createPublicKey({ format: 'jwk', key: { kty: 'RSA', n: jwk.n, e: jwk.e } });
}

function verifyOidcSignature(
	algorithm: OidcIdTokenAlgorithm,
	input: string,
	signature: string,
	key: KeyObject,
): boolean {
	const verifier = createVerify('sha256');

	verifier.update(input);
	verifier.end();
	const bytes = Buffer.from(signature, 'base64url');

	switch (algorithm) {
		case 'ES256':
			return bytes.length === 64 && verifier.verify({ key, dsaEncoding: 'ieee-p1363' }, bytes);
		case 'PS256':
			return verifier.verify(
				{ key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
				bytes,
			);
		case 'RS256':
			return verifier.verify(key, bytes);
	}
}

function oidcAccessTokenHash(accessToken: string): string {
	const digest = createHash('sha256').update(accessToken).digest();

	return digest.subarray(0, digest.length / 2).toString('base64url');
}

function assertIdTokenClaims(
	payload: IdTokenClaims,
	options: {
		issuer: string;
		clientId: string;
		nonce: string;
		accessToken?: string;
		clockToleranceSeconds?: number;
	},
): void {
	const { clockToleranceSeconds = DEFAULT_CLOCK_TOLERANCE_SECONDS } = options;

	if (!Number.isFinite(clockToleranceSeconds) || clockToleranceSeconds < 0) {
		throw new TypeError('OIDC clock tolerance must be a non-negative number of seconds.');
	}

	const toleranceMs = clockToleranceSeconds * 1000;

	const now = Date.now();

	if (payload.iss !== options.issuer) {
		throw new IdentityProviderError('provider-claims', 'OIDC ID token issuer mismatch.');
	}

	const audience = payload.aud;

	const audiences = (Array.isArray(audience) ? audience : [audience]).filter(
		(value): value is string => typeof value === 'string' && value.length > 0,
	);

	if (!audiences.includes(options.clientId)) {
		throw new IdentityProviderError('provider-claims', 'OIDC ID token audience mismatch.');
	}

	if (audiences.length > 1 && payload.azp !== options.clientId) {
		throw new IdentityProviderError('provider-claims', 'OIDC ID token authorized party mismatch.');
	}

	if (payload.azp !== undefined && payload.azp !== options.clientId) {
		throw new IdentityProviderError('provider-claims', 'OIDC ID token authorized party mismatch.');
	}

	// Code-flow ID tokens may omit at_hash. When supplied it must bind the access token.
	if (payload.at_hash !== undefined) {
		if (
			typeof payload.at_hash !== 'string' ||
			!options.accessToken ||
			!timingSafeCompareString(payload.at_hash, oidcAccessTokenHash(options.accessToken))
		) {
			throw new IdentityProviderError(
				'provider-claims',
				'OIDC ID token access token hash mismatch.',
			);
		}
	}

	if (typeof payload.nonce !== 'string' || payload.nonce.length === 0) {
		throw new IdentityProviderError('provider-claims', 'OIDC ID token nonce mismatch.');
	}

	if (payload.nonce !== options.nonce) {
		throw new IdentityProviderError('provider-claims', 'OIDC ID token nonce mismatch.');
	}

	if (
		typeof payload.exp !== 'number' ||
		!Number.isFinite(payload.exp) ||
		payload.exp * 1000 + toleranceMs <= now
	) {
		throw new IdentityProviderError('provider-claims', 'OIDC ID token is expired.');
	}

	if (
		payload.nbf !== undefined &&
		(typeof payload.nbf !== 'number' ||
			!Number.isFinite(payload.nbf) ||
			payload.nbf * 1000 - toleranceMs > now)
	) {
		throw new IdentityProviderError('provider-claims', 'OIDC ID token is not yet valid.');
	}

	// OIDC Core 2: iat is required. A token issued in the future (beyond the skew) is refused.
	if (
		typeof payload.iat !== 'number' ||
		!Number.isFinite(payload.iat) ||
		payload.iat * 1000 - toleranceMs > now
	) {
		throw new IdentityProviderError('provider-claims', 'OIDC ID token issue time is invalid.');
	}
}

async function verifyOidcIdToken(
	token: string,
	options: OidcVerificationOptions,
	state: OidcState,
): Promise<IdTokenClaims> {
	const parts = token.split('.');

	if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
		throw new IdentityProviderError('provider-signature', 'OIDC ID token signature is invalid.');
	}

	const header = decodeJwtHeader(parts[0]);

	const algorithm = options.algorithm ?? 'RS256';

	if (!isOidcIdTokenAlgorithm(algorithm) || header?.alg !== algorithm) {
		throw new IdentityProviderError(
			'provider-signature',
			`OIDC ID token algorithm must be ${algorithm}.`,
		);
	}

	let keys = await loadOidcJwks(options.jwksUri, state);

	let candidates = header.kid ? keys.filter((key) => key.kid === header.kid) : keys;

	if (header.kid && candidates.length === 0) {
		keys = await loadOidcJwks(options.jwksUri, state, { force: true });
		candidates = keys.filter((key) => key.kid === header.kid);
	}

	const signingInput = `${parts[0]}.${parts[1]}`;

	let verified = false;

	for (const jwk of candidates) {
		try {
			const key = publicKeyFromJwk(jwk, algorithm);

			if (key && verifyOidcSignature(algorithm, signingInput, parts[2], key)) {
				verified = true;
				break;
			}
		} catch {
			// An invalid signing key is never a match. Try the remaining published keys.
		}
	}

	if (!verified) {
		throw new IdentityProviderError('provider-signature', 'OIDC ID token signature is invalid.');
	}

	const payload = decodeJwtClaims(parts[1]);

	if (!payload) {
		throw new IdentityProviderError('provider-signature', 'OIDC ID token signature is invalid.');
	}

	if (typeof payload.sub !== 'string' || payload.sub.length > 255 || !payload.sub.trim()) {
		throw new IdentityProviderError(
			'provider-profile',
			'OIDC ID token did not include a stable subject.',
		);
	}

	assertIdTokenClaims(payload, options);

	return payload;
}

export type { OidcIdTokenAlgorithm, OidcClient, OidcNetworkPolicy };
export { createOidcClient, isOidcIdTokenAlgorithm, oidcAccessTokenHash };
