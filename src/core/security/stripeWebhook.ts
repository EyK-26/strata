import { createHmac, timingSafeEqual } from 'node:crypto';

import { UnauthorizedError } from '@getstrata/core/errors/http';

const UNIX_SECONDS = /^\d{1,12}$/u;

const HEX_SHA256 = /^[0-9a-f]{64}$/u;

function parseStripeSignatureHeader(header: string): { timestamp: string; signatures: string[] } {
	let timestamp: string | undefined;

	const signatures: string[] = [];

	for (const entry of header.split(',')) {
		const separator = entry.indexOf('=');

		if (separator <= 0) {
			continue;
		}

		const key = entry.slice(0, separator).trim();

		const value = entry.slice(separator + 1).trim();

		if (key === 't') {
			if (timestamp !== undefined || !UNIX_SECONDS.test(value)) {
				throw new UnauthorizedError('Invalid Stripe signature timestamp.');
			}

			timestamp = value;
		} else if (key === 'v1' && value) {
			signatures.push(value);
		}
	}

	if (timestamp === undefined || signatures.length === 0) {
		throw new UnauthorizedError('Invalid Stripe signature header.');
	}

	return { timestamp, signatures };
}

/**
 * Verifies a `Stripe-Signature` header for the exact raw body. The timestamp must be a plain
 * number of Unix seconds within `toleranceSeconds` of now in either direction; a valid signature
 * still needs the caller's event-id idempotency check to reject replays inside that window.
 */
function verifyStripeWebhookSignature(
	rawBody: string,
	signatureHeader: string | null,
	secret: string,
	toleranceSeconds = 300,
	now = Date.now(),
): void {
	if (!Number.isFinite(toleranceSeconds) || toleranceSeconds <= 0) {
		throw new TypeError('Stripe signature tolerance must be a positive number of seconds.');
	}

	if (!signatureHeader?.trim()) {
		throw new UnauthorizedError('Missing Stripe signature.');
	}

	const { timestamp, signatures } = parseStripeSignatureHeader(signatureHeader);

	const ageSeconds = Math.floor(now / 1000) - Number(timestamp);

	if (ageSeconds > toleranceSeconds) {
		throw new UnauthorizedError('Stripe signature timestamp is too old.');
	}

	if (ageSeconds < -toleranceSeconds) {
		throw new UnauthorizedError('Stripe signature timestamp is in the future.');
	}

	const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest();

	const matched = signatures.some(
		(signature) =>
			HEX_SHA256.test(signature) && timingSafeEqual(Buffer.from(signature, 'hex'), expected),
	);

	if (!matched) {
		throw new UnauthorizedError('Invalid Stripe webhook signature.');
	}
}

export { verifyStripeWebhookSignature };
