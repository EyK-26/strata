import { createHmac, timingSafeEqual } from 'node:crypto';

import { defineEnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';

import { requireConfiguredSecret } from '../runtime/appKeyPrefix';

/** The typed JWT variables the framework reads, with the defaults it applies. */
const jwtEnvSchema = defineEnvSchema({
	JWT_TTL_SECONDS: { integer: true, minimum: 1, default: '3600' },
});

const jwtSigningSchema = defineEnvSchema({
	...jwtEnvSchema,
	JWT_KEY_ID: { default: 'default', pattern: /^[A-Za-z0-9._-]{1,128}$/ },
	JWT_VERIFY_KEYS: { secret: true, default: '{}' },
	JWT_ISSUER: {},
	JWT_AUDIENCE: {},
});

interface JwtPayload {
	sub: string | number;
	role?: string;
	abilities?: string[];
	emailVerifiedAt?: Date | string | null;
	authVersion?: number;
	iat?: number;
	exp?: number;
	nbf?: number;
	iss?: string;
	aud?: string | string[];
	[key: string]: unknown;
}

interface VerifyJwtOptions {
	secret: string;
	/** The signing key id. A single-key setup has the explicit id "default". */
	keyId?: string;
	/** Additional accepted keys, indexed by their exact JOSE kid. */
	verificationKeys?: Readonly<Record<string, string>>;
	issuer?: string;
	audience?: string;
}

interface SignJwtOptions extends VerifyJwtOptions {
	ttlSeconds?: number;
}

export function jwtOptionsFromEnvironment(
	env: Readonly<Record<string, string | undefined>>,
): SignJwtOptions {
	const resolved = resolveEnv(jwtSigningSchema, env);

	let verificationKeys: unknown;

	try {
		verificationKeys = JSON.parse(resolved.JWT_VERIFY_KEYS);
	} catch {
		throw new TypeError('JWT_VERIFY_KEYS must be a JSON object of key ids and secrets.');
	}

	return Object.freeze({
		...validateJwtOptions({
			secret: requireConfiguredSecret(['JWT_SECRET'], 'jwt-secret', env),
			keyId: resolved.JWT_KEY_ID,
			verificationKeys,
			issuer: resolved.JWT_ISSUER,
			audience: resolved.JWT_AUDIENCE,
		}),
		ttlSeconds: resolved.JWT_TTL_SECONDS,
	});
}

function resolveJwtSecret(secret: unknown): string {
	if (typeof secret !== 'string' || secret.trim() === '') {
		throw new TypeError('Explicit JWT secret is required.');
	}

	if (Buffer.byteLength(secret.trim()) < 32) {
		throw new TypeError('Explicit JWT secret must contain at least 32 bytes.');
	}

	return secret.trim();
}

function validKeyId(value: unknown): value is string {
	return typeof value === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(value);
}

/** Validate and snapshot keys at the owning boundary; errors never include key material. */
function validateJwtOptions(
	options: Omit<VerifyJwtOptions, 'verificationKeys'> & { verificationKeys?: unknown },
): Readonly<VerifyJwtOptions> {
	const secret = resolveJwtSecret(options.secret);

	const keyId = options.keyId === undefined ? 'default' : options.keyId;

	if (!validKeyId(keyId)) {
		throw new TypeError(
			'JWT keyId must contain 1–128 letters, digits, dots, underscores or hyphens.',
		);
	}

	const supplied = options.verificationKeys === undefined ? {} : options.verificationKeys;

	if (typeof supplied !== 'object' || supplied === null || Array.isArray(supplied)) {
		throw new TypeError('JWT verificationKeys must be an object of key ids and secrets.');
	}

	const verificationKeys: Record<string, string> = Object.create(null);

	for (const [id, value] of Object.entries(supplied)) {
		if (!validKeyId(id)) {
			throw new TypeError('JWT verificationKeys contains an invalid key id.');
		}

		const key = resolveJwtSecret(value);

		if (id === keyId && key !== secret) {
			throw new TypeError('JWT verificationKeys conflicts with the active signing key.');
		}

		Object.defineProperty(verificationKeys, id, { value: key, enumerable: true });
	}

	for (const value of [options.issuer, options.audience]) {
		if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
			throw new TypeError('JWT issuer and audience must be nonempty strings when configured.');
		}
	}

	return Object.freeze({
		secret,
		keyId,
		verificationKeys: Object.freeze(verificationKeys),
		issuer: options.issuer,
		audience: options.audience,
	});
}

function jwtTtlSeconds(override?: number): number {
	if (override === undefined) {
		return 3600;
	}

	if (!Number.isSafeInteger(override) || override <= 0) {
		throw new TypeError('JWT ttlSeconds must be a positive safe integer.');
	}

	return override;
}

function encodeJson(value: unknown): string {
	return Buffer.from(JSON.stringify(value)).toString('base64url');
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
 * remaining claims are carried through as the issuer wrote them: JwtPayload types them
 * optimistically and every consumer coerces or rechecks them before use.
 */
function decodeJwtClaims(segment: string): JwtPayload | null {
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

	return claims as JwtPayload;
}

function signPart(headerAndPayload: string, secret: string): string {
	return createHmac('sha256', secret).update(headerAndPayload).digest('base64url');
}

function signaturesMatch(left: string, right: string): boolean {
	const leftBuffer = Buffer.from(left);

	const rightBuffer = Buffer.from(right);

	if (leftBuffer.length !== rightBuffer.length) {
		return false;
	}

	return timingSafeEqual(leftBuffer, rightBuffer);
}

function signJwt(payload: JwtPayload, options: SignJwtOptions): string {
	const keys = validateJwtOptions(options);

	const issuedAt = Date.now() / 1000;

	const body: JwtPayload = {
		...payload,
		...(keys.issuer === undefined ? {} : { iss: keys.issuer }),
		...(keys.audience === undefined ? {} : { aud: keys.audience }),
		iat: issuedAt,
		exp: Math.floor(issuedAt) + jwtTtlSeconds(options.ttlSeconds),
	};

	const header = encodeJson({ alg: 'HS256', typ: 'JWT', kid: keys.keyId });

	const data = encodeJson(body);

	const unsigned = `${header}.${data}`;

	const signature = signPart(unsigned, keys.secret);

	return `${unsigned}.${signature}`;
}

function verifyJwt(token: string, options: string | VerifyJwtOptions): JwtPayload | null {
	const keys = validateJwtOptions(typeof options === 'string' ? { secret: options } : options);

	const parts = token.split('.');

	if (parts.length !== 3) {
		return null;
	}

	const [header, data, signature] = parts;

	if (!header || !data || !signature) {
		return null;
	}

	const decodedHeader = decodeJwtHeader(header);

	if (decodedHeader?.alg !== 'HS256' || !validKeyId(decodedHeader.kid)) {
		return null;
	}

	const secret =
		decodedHeader.kid === keys.keyId
			? keys.secret
			: Object.hasOwn(keys.verificationKeys ?? {}, decodedHeader.kid)
				? keys.verificationKeys?.[decodedHeader.kid]
				: undefined;

	if (secret === undefined || !signaturesMatch(signature, signPart(`${header}.${data}`, secret))) {
		return null;
	}

	const payload = decodeJwtClaims(data);

	if (!payload) {
		return null;
	}

	const now = Date.now() / 1000;

	if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= now) {
		return null;
	}

	for (const claim of [payload.iat, payload.nbf]) {
		if (
			claim !== undefined &&
			(typeof claim !== 'number' || !Number.isFinite(claim) || claim > now + 60)
		) {
			return null;
		}
	}

	if (keys.issuer !== undefined && payload.iss !== keys.issuer) {
		return null;
	}

	if (
		keys.audience !== undefined &&
		payload.aud !== keys.audience &&
		!(
			Array.isArray(payload.aud) &&
			payload.aud.every((audience) => typeof audience === 'string') &&
			payload.aud.includes(keys.audience)
		)
	) {
		return null;
	}

	return payload;
}

export type { JwtPayload, SignJwtOptions, VerifyJwtOptions };
export {
	decodeJwtClaims,
	decodeJwtHeader,
	jwtEnvSchema,
	jwtTtlSeconds,
	resolveJwtSecret,
	signJwt,
	validateJwtOptions,
	verifyJwt,
};
