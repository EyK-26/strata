import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';

import { verifyStripeWebhookSignature } from '@getstrata/core/security/stripeWebhook';

describe('verifyStripeWebhookSignature', () => {
	test('accepts a valid Stripe signature', () => {
		const secret = 'whsec_test';

		const timestamp = Math.floor(Date.now() / 1000).toString();

		const rawBody = '{"type":"customer.subscription.updated"}';

		const signature = createHmac('sha256', secret)
			.update(`${timestamp}.${rawBody}`, 'utf8')
			.digest('hex');

		expect(() =>
			verifyStripeWebhookSignature(rawBody, `t=${timestamp},v1=${signature}`, secret),
		).not.toThrow();
	});

	test('rejects tampered payloads', () => {
		const secret = 'whsec_test';

		const timestamp = Math.floor(Date.now() / 1000).toString();

		const rawBody = '{"type":"customer.subscription.updated"}';

		const signature = createHmac('sha256', secret)
			.update(`${timestamp}.${rawBody}`, 'utf8')
			.digest('hex');

		expect(() =>
			verifyStripeWebhookSignature(
				'{"type":"customer.subscription.deleted"}',
				`t=${timestamp},v1=${signature}`,
				secret,
			),
		).toThrow(/Invalid Stripe webhook signature/);
	});

	test('rejects missing, malformed, stale, and invalid timestamps', () => {
		const secret = 'whsec_test';

		const rawBody = '{"type":"customer.subscription.updated"}';

		expect(() => verifyStripeWebhookSignature(rawBody, null, secret)).toThrow(
			/Missing Stripe signature/,
		);
		expect(() => verifyStripeWebhookSignature(rawBody, 'v1=only', secret)).toThrow(
			/Invalid Stripe signature header/,
		);
		expect(() => verifyStripeWebhookSignature(rawBody, 't=not-a-number,v1=abc', secret)).toThrow(
			/Invalid Stripe signature timestamp/,
		);

		const staleTimestamp = (Math.floor(Date.now() / 1000) - 600).toString();

		const staleSignature = createHmac('sha256', secret)
			.update(`${staleTimestamp}.${rawBody}`, 'utf8')
			.digest('hex');

		expect(() =>
			verifyStripeWebhookSignature(
				rawBody,
				`t=${staleTimestamp},v1=${staleSignature}`,
				secret,
				300,
			),
		).toThrow(/timestamp is too old/);
	});
});

describe('verifyStripeWebhookSignature timestamp and header strictness', () => {
	const secret = 'whsec_test';

	const rawBody = '{"id":"evt_1","type":"invoice.paid"}';

	const now = 1_800_000_000_000;

	const sign = (t: string) =>
		`t=${t},v1=${createHmac('sha256', secret).update(`${t}.${rawBody}`, 'utf8').digest('hex')}`;

	test.each([
		['just inside the past tolerance', -300, null],
		['just outside the past tolerance', -301, 'Stripe signature timestamp is too old.'],
		['just inside the future tolerance', 300, null],
		['just outside the future tolerance', 301, 'Stripe signature timestamp is in the future.'],
		['ten years in the future', 315_360_000, 'Stripe signature timestamp is in the future.'],
	] as const)('timestamp %s', (_name, offset, message) => {
		const header = sign(String(now / 1000 + offset));

		const verify = () => verifyStripeWebhookSignature(rawBody, header, secret, 300, now);

		if (message) {
			expect(verify).toThrow(message);
		} else {
			expect(verify).not.toThrow();
		}
	});

	test.each([
		['trailing junk', `${now / 1000}abc`],
		['leading sign', `+${now / 1000}`],
		['exponent', '1.8e9'],
		['fraction', `${now / 1000}.5`],
		['empty', ''],
		['over 12 digits', '1'.repeat(13)],
	])('rejects a t= value with %s', (_name, t) => {
		const signature = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');

		expect(() =>
			verifyStripeWebhookSignature(rawBody, `t=${t},v1=${signature}`, secret, 300, now),
		).toThrow('Invalid Stripe signature timestamp.');
	});

	test('rejects a duplicated t= entry and ignores other schemes', () => {
		const valid = sign(String(now / 1000));

		expect(() => verifyStripeWebhookSignature(rawBody, `t=1,${valid}`, secret, 300, now)).toThrow(
			'Invalid Stripe signature timestamp.',
		);
		expect(() =>
			verifyStripeWebhookSignature(rawBody, `${valid},v0=legacy,junk`, secret, 300, now),
		).not.toThrow();
		expect(() =>
			verifyStripeWebhookSignature(rawBody, `${valid.replace(/v1=.*/u, 'v1=')}`, secret, 300, now),
		).toThrow('Invalid Stripe signature header.');
	});

	test('rejects uppercase hex and a non-positive tolerance', () => {
		const valid = sign(String(now / 1000));

		expect(() =>
			verifyStripeWebhookSignature(
				rawBody,
				valid.toUpperCase().replace('T=', 't=').replace('V1=', 'v1='),
				secret,
				300,
				now,
			),
		).toThrow('Invalid Stripe webhook signature.');
		expect(() => verifyStripeWebhookSignature(rawBody, valid, secret, 0, now)).toThrow(
			/tolerance must be a positive number/,
		);
		expect(() => verifyStripeWebhookSignature(rawBody, valid, secret, Number.NaN, now)).toThrow(
			/tolerance must be a positive number/,
		);
	});
});
