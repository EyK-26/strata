import { expect, test } from 'bun:test';

import { deliveryFailure, PermanentOutboxFailure } from '../../src/core/events/outbox/diagnostics';

test('outbox diagnostics use bounded fixed messages and distinguish permanent preconditions', () => {
	for (const code of [
		'invalid_event',
		'invalid_payload',
		'tenant_unresolved',
		'listener_unregistered',
	] as const) {
		const failure = new PermanentOutboxFailure(code);

		expect(failure.failure.code).toBe(code);
		expect(failure.failure.permanent).toBe(true);
		expect(failure.message).toBe(failure.failure.message);
		expect(new TextEncoder().encode(failure.message).byteLength).toBeLessThanOrEqual(256);
	}

	for (const code of [
		'listener_failed',
		'delivery_cancelled',
		'lease_expired',
		'lease_lost',
		'lease_renewal_failed',
	] as const) {
		const failure = deliveryFailure(code);

		expect(failure.permanent).toBe(false);
		expect(failure.message.length).toBeGreaterThan(0);
		expect(new TextEncoder().encode(failure.message).byteLength).toBeLessThanOrEqual(256);
	}

	const failure = deliveryFailure('listener_failed');

	Reflect.set(failure, 'message', 'one delivery cannot poison later diagnostics');
	expect(deliveryFailure('listener_failed').message).toBe('Durable listener execution failed.');
});
