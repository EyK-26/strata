import { expect, test } from 'bun:test';

import { createOutboxMetricsCollector } from '@getstrata/core/events/outbox';

// The collector validates its options when it is created, before any observation runs.
const observeReadOnly = async () => {
	throw new Error('Option validation must not observe the database.');
};

test('outbox metrics require an observation runner', () => {
	expect(() => createOutboxMetricsCollector({ observeReadOnly: undefined as never })).toThrow(
		'Outbox metrics require an explicit read-only observation runner.',
	);
});

test.each([0, 5001, 1.5, Number.NaN])('outbox metrics refuse a %p ms timeout', (timeoutMs) => {
	expect(() => createOutboxMetricsCollector({ observeReadOnly, timeoutMs })).toThrow(
		'Outbox metrics timeout must be between 1 and 5000 milliseconds.',
	);
});

test.each([0, 1001, 1.5, Number.NaN])(
	'outbox metrics refuse a sample limit of %p',
	(sampleLimit) => {
		expect(() => createOutboxMetricsCollector({ observeReadOnly, sampleLimit })).toThrow(
			'Outbox metrics sample limit must be between 1 and 1000.',
		);
	},
);

test('outbox metrics accept the bounds of each option', async () => {
	for (const options of [
		{ timeoutMs: 1, sampleLimit: 1 },
		{ timeoutMs: 5000, sampleLimit: 1000 },
	]) {
		await createOutboxMetricsCollector({ observeReadOnly, ...options }).close();
	}
});
