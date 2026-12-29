import { expect, test } from 'bun:test';

import { createMetricsRoutes } from '#bootstrap/metricsRoutes';
import type { ReadOnlyObservation } from '#core/database/ownedReadOnlyObservation';
import { createSampleCollector } from '#core/metrics/sampleCollector';

const database = {
	execute: async () => {
		throw new Error('These collections read nothing.');
	},
};

const observeReadOnly: ReadOnlyObservation = (_timeoutMs, work) => work(database);

test.each(['outbox', 'failedJobs'] as const)(
	'metrics.%s refuses a timeout or sample limit out of range before it reads',
	(name) => {
		const configure = (options: { timeoutMs?: number; sampleLimit?: number }) => () =>
			createMetricsRoutes({
				authorization: { production: false },
				[name]: { observeReadOnly, ...options },
			});

		for (const timeoutMs of [0, -1, 5001, 1.5, Number.NaN]) {
			expect(configure({ timeoutMs })).toThrow(
				`metrics.${name}.timeoutMs must be a whole number from 1 to 5000.`,
			);
		}

		for (const sampleLimit of [0, -1, 1001, 1.5, Number.NaN]) {
			expect(configure({ sampleLimit })).toThrow(
				`metrics.${name}.sampleLimit must be a whole number from 1 to 1000.`,
			);
		}

		for (const options of [
			{},
			{ timeoutMs: 1, sampleLimit: 1 },
			{ timeoutMs: 5000, sampleLimit: 1000 },
		]) {
			expect(configure(options)).not.toThrow();
		}
	},
);

test('one collection runs at a time, and the next starts once it has settled', async () => {
	const gate = Promise.withResolvers<void>();

	const collector = createSampleCollector('outbox', { observeReadOnly }, async (_, sampleLimit) => {
		await gate.promise;

		return sampleLimit;
	});

	const first = collector.collect();

	await expect(collector.collect()).rejects.toThrow('The outbox collection is still settling.');
	gate.resolve();
	expect(await first).toBe(500);
	expect(await collector.collect()).toBe(500);
	await collector.close();
	await expect(collector.collect()).rejects.toThrow('The outbox collection is closed.');
});

test('a read that outlives the timeout fails its scrape, and close waits for it to end', async () => {
	const read = Promise.withResolvers<never>();

	const collector = createSampleCollector(
		'failedJobs',
		{ observeReadOnly, timeoutMs: 5 },
		() => read.promise,
	);

	await expect(collector.collect()).rejects.toThrow('The failedJobs collection timed out.');
	await expect(collector.collect()).rejects.toThrow('The failedJobs collection is still settling.');

	let closed = false;

	const closing = collector.close().then(() => {
		closed = true;
	});

	await Bun.sleep(1);
	expect(closed).toBe(false);
	read.reject(new Error('late failure'));
	await closing;
});
