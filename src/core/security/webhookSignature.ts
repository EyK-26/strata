import { createHmac, timingSafeEqual } from 'node:crypto';

import { UnauthorizedError } from '@getstrata/core/errors/http';

/**
 * Outbound webhook signatures. The signed content is `${timestamp}.${id}.${body}` and the header
 * value is `t=<unix seconds>,id=<delivery id>,v1=<hex HMAC-SHA256>`. The timestamp bounds replay
 * and the delivery id lets a receiver deduplicate retries of one delivery.
 */
interface WebhookSignatureInput {
	readonly secret: string;
	readonly body: string;
	/** Stable per delivery: every retry of one delivery carries the same id. */
	readonly id: string;
	/** Unix time in whole seconds at which this attempt is sent. */
	readonly timestamp: number;
}

interface VerifyWebhookSignatureOptions {
	/** Largest accepted distance between the signed timestamp and now, in either direction. */
	readonly toleranceSeconds?: number;
	/** Current time in milliseconds; defaults to `Date.now()`. */
	readonly now?: number;
}

interface VerifiedWebhookSignature {
	readonly id: string;
	readonly timestamp: number;
}

const DEFAULT_TOLERANCE_SECONDS = 300;

const WEBHOOK_DELIVERY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

const UNIX_SECONDS = /^\d{1,12}$/u;

const HEX_SHA256 = /^[0-9a-f]{64}$/u;

function assertSigningInput({ secret, body, id, timestamp }: WebhookSignatureInput): void {
	if (typeof secret !== 'string' || secret.length === 0) {
		throw new TypeError('A webhook signing secret is required.');
	}

	if (typeof body !== 'string') {
		throw new TypeError('A webhook body must be the exact string that is sent.');
	}

	if (typeof id !== 'string' || !WEBHOOK_DELIVERY_ID.test(id)) {
		throw new TypeError(
			'A webhook delivery id is 1-128 characters of letters, digits, ".", "_", ":" or "-".',
		);
	}

	if (!Number.isSafeInteger(timestamp) || timestamp < 0 || !UNIX_SECONDS.test(String(timestamp))) {
		throw new TypeError('A webhook timestamp is a whole number of Unix seconds.');
	}
}

function hmacHex(secret: string, timestamp: string, id: string, body: string): string {
	return createHmac('sha256', secret).update(`${timestamp}.${id}.${body}`, 'utf8').digest('hex');
}

/** The `v1` signature: hex HMAC-SHA256 of `${timestamp}.${id}.${body}`. */
function signWebhookPayload(input: WebhookSignatureInput): string {
	assertSigningInput(input);

	return hmacHex(input.secret, String(input.timestamp), input.id, input.body);
}

/** The signature header value: `t=<timestamp>,id=<id>,v1=<signature>`. */
function webhookSignatureHeaderValue(input: WebhookSignatureInput): string {
	return `t=${input.timestamp},id=${input.id},v1=${signWebhookPayload(input)}`;
}

function signedWebhookHeaders(
	input: WebhookSignatureInput,
	headerName = 'x-strata-signature',
): Record<string, string> {
	return { [headerName]: webhookSignatureHeaderValue(input) };
}

function parseSignatureHeader(header: string): {
	timestamp: string;
	id: string;
	signatures: string[];
} {
	let timestamp: string | undefined;

	let id: string | undefined;

	const signatures: string[] = [];

	for (const entry of header.split(',')) {
		const separator = entry.indexOf('=');

		const key = entry.slice(0, Math.max(separator, 0)).trim();

		const value = entry.slice(separator + 1).trim();

		if (separator <= 0 || value.length === 0) {
			throw new UnauthorizedError('Invalid webhook signature header.');
		}

		if (key === 't') {
			if (timestamp !== undefined || !UNIX_SECONDS.test(value)) {
				throw new UnauthorizedError('Invalid webhook signature timestamp.');
			}

			timestamp = value;
		} else if (key === 'id') {
			if (id !== undefined || !WEBHOOK_DELIVERY_ID.test(value)) {
				throw new UnauthorizedError('Invalid webhook delivery id.');
			}

			id = value;
		} else if (key === 'v1') {
			signatures.push(value);
		}
		// Unknown schemes are ignored so senders can add newer ones alongside v1.
	}

	if (timestamp === undefined || id === undefined || signatures.length === 0) {
		throw new UnauthorizedError('Invalid webhook signature header.');
	}

	return { timestamp, id, signatures };
}

/**
 * Verifies a signature header for the exact raw body received. Pass several secrets while
 * rotating one. Throws `UnauthorizedError` unless a `v1` signature matches and the timestamp is
 * within `toleranceSeconds` (default 300) of now. Store the returned id to reject replays and
 * deduplicate retries within the tolerance window.
 */
function verifyWebhookSignature(
	rawBody: string,
	signatureHeader: string | null | undefined,
	secret: string | readonly string[],
	options: VerifyWebhookSignatureOptions = {},
): VerifiedWebhookSignature {
	const { toleranceSeconds = DEFAULT_TOLERANCE_SECONDS, now = Date.now() } = options;

	if (!Number.isFinite(toleranceSeconds) || toleranceSeconds <= 0) {
		throw new TypeError('Webhook signature tolerance must be a positive number of seconds.');
	}

	const secrets = typeof secret === 'string' ? [secret] : [...secret];

	if (secrets.length === 0 || secrets.some((value) => typeof value !== 'string' || !value)) {
		throw new TypeError('A webhook signing secret is required.');
	}

	if (typeof rawBody !== 'string') {
		throw new TypeError('Verify the raw request body string.');
	}

	if (!signatureHeader?.trim()) {
		throw new UnauthorizedError('Missing webhook signature.');
	}

	const { timestamp, id, signatures } = parseSignatureHeader(signatureHeader);

	if (Math.abs(Math.floor(now / 1000) - Number(timestamp)) > toleranceSeconds) {
		throw new UnauthorizedError('Webhook signature timestamp is outside the tolerance.');
	}

	const presented = signatures.filter((value) => HEX_SHA256.test(value));

	const matched = secrets.some((candidate) => {
		const expected = Buffer.from(hmacHex(candidate, timestamp, id, rawBody), 'hex');

		return presented.some((value) => timingSafeEqual(Buffer.from(value, 'hex'), expected));
	});

	if (!matched) {
		throw new UnauthorizedError('Invalid webhook signature.');
	}

	return Object.freeze({ id, timestamp: Number(timestamp) });
}

export type { VerifiedWebhookSignature, VerifyWebhookSignatureOptions, WebhookSignatureInput };
export {
	signedWebhookHeaders,
	signWebhookPayload,
	verifyWebhookSignature,
	webhookSignatureHeaderValue,
};
