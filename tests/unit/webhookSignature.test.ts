import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { UnauthorizedError } from '@getstrata/core/errors/http';
import { webhookSignatureHeader } from '@getstrata/core/runtime/appKeyPrefix';
import {
	signedWebhookHeaders,
	signWebhookPayload,
	verifyWebhookSignature,
	webhookSignatureHeaderValue,
} from '@getstrata/core/security/webhookSignature';

const secret = 'hook-secret';

const body = JSON.stringify({ event: 'notes.created', data: { id: 1 } });

const id = '6b0f3f0e-4a7e-4c55-9d6a-2b1c3f6f9e10';

const timestamp = 1_800_000_000;

const now = timestamp * 1000;

function hmac(content: string, key = secret): string {
	return createHmac('sha256', key).update(content).digest('hex');
}

const signature = hmac(`${timestamp}.${id}.${body}`);

const header = `t=${timestamp},id=${id},v1=${signature}`;

describe('webhook signing', () => {
	test('published @getstrata/core/security/webhookSignature is exported', async () => {
		const pkg = JSON.parse(
			await readFile(join(import.meta.dir, '../../packages/strata-core/package.json'), 'utf8'),
		) as { exports: Record<string, unknown> };

		expect(pkg.exports['./security/webhookSignature']).toBeDefined();
	});

	test('signs `${t}.${id}.${body}` and sends t, id and v1 in one header', () => {
		const input = { secret, body, id, timestamp };

		expect(signWebhookPayload(input)).toBe(signature);
		expect(webhookSignatureHeaderValue(input)).toBe(header);
		expect(signedWebhookHeaders(input)).toEqual({ [webhookSignatureHeader({})]: header });
		expect(signedWebhookHeaders(input, 'x-shop-signature')).toEqual({
			'x-shop-signature': header,
		});
	});

	test('two deliveries of the same body are distinguishable', () => {
		const first = webhookSignatureHeaderValue({ secret, body, id: 'delivery-1', timestamp });

		const second = webhookSignatureHeaderValue({ secret, body, id: 'delivery-2', timestamp });

		const later = webhookSignatureHeaderValue({ secret, body, id: 'delivery-1', timestamp: 1 });

		expect(new Set([first, second, later]).size).toBe(3);
	});

	test.each([
		['empty secret', { secret: '' }, /signing secret is required/],
		['non-string body', { body: Buffer.from(body) }, /exact string/],
		['empty id', { id: '' }, /delivery id/],
		['id with a comma', { id: 'a,v1=forged' }, /delivery id/],
		['id with whitespace', { id: 'a b' }, /delivery id/],
		['id over 128 characters', { id: 'a'.repeat(129) }, /delivery id/],
		['fractional timestamp', { timestamp: 1.5 }, /Unix seconds/],
		['negative timestamp', { timestamp: -1 }, /Unix seconds/],
		['timestamp over 12 digits', { timestamp: 10 ** 12 }, /Unix seconds/],
	] as const)('rejects signing input: %s', (_name, override, message) => {
		expect(() => signWebhookPayload({ secret, body, id, timestamp, ...override } as never)).toThrow(
			message,
		);
	});

	test('accepts the longest delivery id', () => {
		expect(signWebhookPayload({ secret, body, id: 'a'.repeat(128), timestamp })).toMatch(
			/^[0-9a-f]{64}$/,
		);
	});
});

describe('verifyWebhookSignature', () => {
	test('returns the delivery id and timestamp of a valid signature', () => {
		expect(verifyWebhookSignature(body, header, secret, { now })).toEqual({ id, timestamp });
	});

	test('accepts any matching v1 and any of several rotating secrets', () => {
		const rotated = `t=${timestamp},id=${id},v1=${'0'.repeat(64)},v1=${signature},v0=ignored`;

		expect(verifyWebhookSignature(body, rotated, ['new-secret', secret], { now }).id).toBe(id);
	});

	test('tolerates whitespace around entries', () => {
		expect(
			verifyWebhookSignature(body, ` t = ${timestamp} , id=${id} , v1=${signature} `, secret, {
				now,
			}).timestamp,
		).toBe(timestamp);
	});

	test.each([
		['just inside the past tolerance', -300, true],
		['just outside the past tolerance', -301, false],
		['just inside the future tolerance', 300, true],
		['just outside the future tolerance', 301, false],
		['ten years in the future', 315_360_000, false],
	] as const)('timestamp %s', (_name, offsetSeconds, accepted) => {
		const t = timestamp + offsetSeconds;

		const signed = `t=${t},id=${id},v1=${hmac(`${t}.${id}.${body}`)}`;

		const verify = () => verifyWebhookSignature(body, signed, secret, { now });

		if (accepted) {
			expect(verify().timestamp).toBe(t);
		} else {
			expect(verify).toThrow('Webhook signature timestamp is outside the tolerance.');
		}
	});

	test('uses the configured tolerance and the clock by default', () => {
		const t = Math.floor(Date.now() / 1000) - 30;

		const signed = `t=${t},id=${id},v1=${hmac(`${t}.${id}.${body}`)}`;

		expect(verifyWebhookSignature(body, signed, secret).id).toBe(id);
		expect(() => verifyWebhookSignature(body, signed, secret, { toleranceSeconds: 10 })).toThrow(
			/outside the tolerance/,
		);
	});

	test.each([
		['missing header', null, 'Missing webhook signature.'],
		['blank header', '  ', 'Missing webhook signature.'],
		['no t', `id=${id},v1=${signature}`, 'Invalid webhook signature header.'],
		['no id', `t=${timestamp},v1=${signature}`, 'Invalid webhook signature header.'],
		['no v1', `t=${timestamp},id=${id}`, 'Invalid webhook signature header.'],
		['entry without =', `t=${timestamp},id=${id},v1`, 'Invalid webhook signature header.'],
		['empty value', `t=${timestamp},id=,v1=${signature}`, 'Invalid webhook signature header.'],
		[
			'empty key',
			`=1,t=${timestamp},id=${id},v1=${signature}`,
			'Invalid webhook signature header.',
		],
		[
			't with junk',
			`t=${timestamp}abc,id=${id},v1=${signature}`,
			'Invalid webhook signature timestamp.',
		],
		[
			'signed t',
			`t=+${timestamp},id=${id},v1=${signature}`,
			'Invalid webhook signature timestamp.',
		],
		['exponent t', `t=1e9,id=${id},v1=${signature}`, 'Invalid webhook signature timestamp.'],
		[
			'duplicate t',
			`t=${timestamp},t=${timestamp},id=${id},v1=${signature}`,
			'Invalid webhook signature timestamp.',
		],
		[
			'duplicate id',
			`t=${timestamp},id=${id},id=other,v1=${signature}`,
			'Invalid webhook delivery id.',
		],
		['malformed id', `t=${timestamp},id=a b,v1=${signature}`, 'Invalid webhook delivery id.'],
		[
			'wrong signature',
			`t=${timestamp},id=${id},v1=${'f'.repeat(64)}`,
			'Invalid webhook signature.',
		],
		['short signature', `t=${timestamp},id=${id},v1=abc`, 'Invalid webhook signature.'],
		[
			'uppercase hex',
			`t=${timestamp},id=${id},v1=${signature.toUpperCase()}`,
			'Invalid webhook signature.',
		],
		[
			'signature for another id',
			`t=${timestamp},id=other,v1=${signature}`,
			'Invalid webhook signature.',
		],
	] as const)('rejects %s', (_name, value, message) => {
		let caught: unknown;

		try {
			verifyWebhookSignature(body, value, secret, { now });
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(UnauthorizedError);
		expect((caught as Error).message).toBe(message);
	});

	test('rejects a tampered body and a different secret', () => {
		expect(() => verifyWebhookSignature(`${body} `, header, secret, { now })).toThrow(
			'Invalid webhook signature.',
		);
		expect(() => verifyWebhookSignature(body, header, 'other-secret', { now })).toThrow(
			'Invalid webhook signature.',
		);
	});

	test.each([
		['zero tolerance', { toleranceSeconds: 0 }, secret, body, /tolerance/],
		['infinite tolerance', { toleranceSeconds: Infinity }, secret, body, /tolerance/],
		['no secrets', {}, [], body, /signing secret/],
		['empty secret', {}, [''], body, /signing secret/],
		['non-string body', {}, secret, Buffer.from(body), /raw request body/],
	] as const)('rejects misuse: %s', (_name, options, key, raw, message) => {
		expect(() =>
			verifyWebhookSignature(raw as never, header, key as never, { now, ...options }),
		).toThrow(message);
	});
});
