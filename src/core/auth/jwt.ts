import { createHmac, timingSafeEqual } from 'node:crypto';

import { defineEnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';

import { requireConfiguredSecret } from '../runtime/appKeyPrefix';

/** The typed JWT variables the framework reads, with the defaults it applies. */
const jwtEnvSchema = defineEnvSchema({
	JWT_TTL_SECONDS: { integer: true, minimum: 1, default: '3600' },
});

interface JwtPayload {
	sub: string | number;
	role?: string;
	abilities?: string[];
	emailVerifiedAt?: Date | string | null;
	authVersion?: number;
	iat?: number;
	exp?: number;
	[key: string]: unknown;
}

interface SignJwtOptions {
	secret: string;
	ttlSeconds?: number;
}

export function jwtOptionsFromEnvironment(
	env: Readonly<Record<string, string | undefined>>,
): SignJwtOptions {
	const ttl = resolveEnv(jwtEnvSchema, env);

	return Object.freeze({
		secret: requireConfiguredSecret(['JWT_SECRET'], 'jwt-secret', env),
		ttlSeconds: ttl.JWT_TTL_SECONDS,
	});
}

function resolveJwtSecret(secret: string): string {
	if (secret?.trim()) {
		return secret.trim();
	}

	throw new TypeError('Explicit JWT secret is required.');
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

	if (typeof header !== 'object' || header === null) {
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

	if (typeof claims !== 'object' || claims === null || !('sub' in claims)) {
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
	const issuedAt = Date.now() / 1000;

	const body: JwtPayload = {
		...payload,
		iat: issuedAt,
		exp: Math.floor(issuedAt) + jwtTtlSeconds(options.ttlSeconds),
	};

	const header = encodeJson({ alg: 'HS256', typ: 'JWT' });

	const data = encodeJson(body);

	const unsigned = `${header}.${data}`;

	const signature = signPart(unsigned, resolveJwtSecret(options.secret));

	return `${unsigned}.${signature}`;
}

function verifyJwt(token: string, secret: string): JwtPayload | null {
	const parts = token.split('.');

	if (parts.length !== 3) {
		return null;
	}

	const [header, data, signature] = parts;

	if (!header || !data || !signature) {
		return null;
	}

	const expected = signPart(`${header}.${data}`, resolveJwtSecret(secret));

	if (!signaturesMatch(signature, expected)) {
		return null;
	}

	if (decodeJwtHeader(header)?.alg !== 'HS256') {
		return null;
	}

	const payload = decodeJwtClaims(data);

	if (!payload) {
		return null;
	}

	if (
		typeof payload.exp !== 'number' ||
		!Number.isFinite(payload.exp) ||
		payload.exp * 1000 <= Date.now()
	) {
		return null;
	}

	return payload;
}

export type { JwtPayload, SignJwtOptions };
export {
	decodeJwtClaims,
	decodeJwtHeader,
	jwtEnvSchema,
	jwtTtlSeconds,
	resolveJwtSecret,
	signJwt,
	verifyJwt,
};
