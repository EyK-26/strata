import { beforeEach, expect, test } from 'bun:test';

import {
	createOwnedReadOnlyObservation,
	type ReadOnlyObservation,
} from '@getstrata/core/database/ownedReadOnlyObservation';
import { postgresDialect } from '@getstrata/core/database/sqlDialects';
import { createOutboxMetricsCollector, renderOutboxMetrics } from '@getstrata/core/events/outbox';
import { createApplication } from '@getstrata/core/runtime/application';

const states = [
	'pending_due',
	'pending_waiting',
	'processing_active',
	'processing_expired',
	'processing_unleased',
	'failed',
];

let rows: unknown[];

let observeReadOnly: ReadOnlyObservation;

beforeEach(() => {
	rows = states.map((state) => ({
		state,
		count: 0,
		lateness_ms: state === 'pending_due' || state === 'processing_expired' ? 0 : null,
	}));
	observeReadOnly = async (_timeout, work) =>
		work(
			{
				dialect: postgresDialect,
				execute: async <R>({ text }: import('@getstrata/core/database/driverPorts').SqlStatement) =>
					(text.includes('WITH snapshot_clock') ? rows : []) as R[],
			},
			() => 1000,
		);
});

test('outbox metrics reject an overlapping collection and admit one after settlement', async () => {
	const read = observeReadOnly;

	const gate = Promise.withResolvers<void>();

	const collector = createOutboxMetricsCollector({
		async observeReadOnly(timeout, work) {
			await gate.promise;

			return read(timeout, work);
		},
	});

	const first = collector.collect();

	try {
		await expect(collector.collect()).rejects.toThrow(
			'Outbox metrics collection is still settling.',
		);
	} finally {
		gate.resolve();
	}

	const baseline = await first;

	expect(await collector.collect()).toEqual(baseline);
	await collector.close();
});

test('malformed database responses fail rather than produce metrics', async () => {
	const valid = rows;

	for (const invalid of [
		[],
		valid.slice(1),
		valid.map((row, index) =>
			index === 0 ? { state: 'pending_due', count: -1, lateness_ms: 0 } : row,
		),
		valid.map((row, index) =>
			index === 0 ? { state: 'pending_due', count: 502, lateness_ms: 0 } : row,
		),
		valid.map((row, index) =>
			index === 0 ? { state: 'pending_due', count: 0, lateness_ms: null } : row,
		),
		valid.map((row, index) =>
			index === 0 ? { state: 'pending_due', count: 0, lateness_ms: Infinity } : row,
		),
		valid.map((row, index) =>
			index === 0 ? { state: 'pending_due', count: 0, lateness_ms: -1 } : row,
		),
	]) {
		rows = invalid;
		const collector = createOutboxMetricsCollector({ observeReadOnly });

		try {
			await expect(collector.collect()).rejects.toThrow('Invalid outbox metrics');
		} finally {
			await collector.close();
		}
	}
});

test('renderer validates fixed state vocabulary and numeric observations', async () => {
	const collector = createOutboxMetricsCollector({ observeReadOnly });

	const snapshot = await collector.collect();

	expect(renderOutboxMetrics(snapshot)).toContain('strata_outbox_collector_success 1');
	for (const limit of [0, 1001, 1.5]) {
		expect(() => renderOutboxMetrics({ ...snapshot, sampleLimit: limit })).toThrow();
	}

	expect(() => renderOutboxMetrics({ ...snapshot, states: [] })).toThrow();
	const first = snapshot.states[0];

	if (!first) {
		throw new Error('Missing fixture');
	}

	for (const row of [
		{ ...first, count: -1 },
		{ ...first, count: 501 },
		{ ...first, actionableLatenessSeconds: NaN },
		{ ...first, actionableLatenessSeconds: -1 },
	]) {
		expect(() =>
			renderOutboxMetrics({ ...snapshot, states: [row, ...snapshot.states.slice(1)] }),
		).toThrow();
	}

	expect(() =>
		renderOutboxMetrics({ ...snapshot, states: snapshot.states.map(() => first) }),
	).toThrow();
	await collector.close();
});

test('outbox metrics reject invalid timeouts and sample limits before collection', () => {
	for (const timeoutMs of [0, 5001, NaN]) {
		expect(() => createOutboxMetricsCollector({ observeReadOnly, timeoutMs })).toThrow(
			'Outbox metrics timeout',
		);
	}

	for (const sampleLimit of [0, 1001, 1.5]) {
		expect(() => createOutboxMetricsCollector({ observeReadOnly, sampleLimit })).toThrow(
			'Outbox metrics sample limit',
		);
	}
});

test('an unsupported immutable observation driver is rejected before application effects', () => {
	const dialect = postgresDialect;

	expect(Object.isFrozen(dialect)).toBe(true);
	expect(Reflect.set(dialect, 'driver', 'unsupported')).toBe(false);
	let effects = 0;

	const app = createApplication({
		providers: [
			{
				name: 'fixture',
				setup() {
					effects++;
				},
			},
		],
	});

	expect(() =>
		createOwnedReadOnlyObservation(app, 'main', { driver: 'unsupported' } as never),
	).toThrow('Unsupported database driver "unsupported"');
	expect(effects).toBe(0);
	expect(postgresDialect).toBe(dialect);
});

test('metrics construction requires its explicit observation runner without an ambient fallback', () => {
	for (const observeReadOnly of [undefined, null, {}, 'default']) {
		expect(() => createOutboxMetricsCollector({ observeReadOnly } as never)).toThrow(
			'Outbox metrics require an explicit read-only observation runner',
		);
	}
});

test('a scrape that outlives the timeout rejects, and close waits for the late failure', async () => {
	let fail: ((error: Error) => void) | undefined;

	// The observation never answers within the timeout, so only the collector's timer can settle collect().
	const observeReadOnly: ReadOnlyObservation = () =>
		new Promise((_resolve, reject) => {
			fail = reject;
		});

	const collector = createOutboxMetricsCollector({ observeReadOnly, timeoutMs: 5 });

	await expect(collector.collect()).rejects.toThrow('Outbox metrics collection timed out.');
	await expect(collector.collect()).rejects.toThrow('Outbox metrics collection is still settling.');

	const closing = collector.close();

	fail?.(new Error('late observation failure'));
	await closing;
	await expect(collector.collect()).rejects.toThrow('Outbox metrics collector is closed.');
});
