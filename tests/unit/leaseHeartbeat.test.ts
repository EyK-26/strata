import { expect, test } from 'bun:test';

import {
	type LeaseLoss,
	type LeaseRenewalPurpose,
	runLeaseHeartbeat,
} from '../../src/core/runtime/leaseHeartbeat';

/** Renewals that settle only when the test says so. */
function controlledRenewals() {
	const calls: { purpose: LeaseRenewalPurpose; reply: PromiseWithResolvers<boolean> }[] = [];

	const losses: LeaseLoss[] = [];

	const started = async (count: number) => {
		while (calls.length < count) {
			await Bun.sleep(1);
		}

		const call = calls[count - 1];

		if (!call) {
			throw new Error('Missing renewal.');
		}

		return call.reply;
	};

	return {
		calls,
		losses,
		started,
		renew: (purpose: LeaseRenewalPurpose) => {
			const reply = Promise.withResolvers<boolean>();

			calls.push({ purpose, reply });

			return reply.promise;
		},
		onLost: (loss: LeaseLoss) => losses.push(loss),
	};
}

test('refuses a lease or interval a timer cannot keep', () => {
	const options = { renew: async () => true, onLost: () => {} };

	for (const leaseMs of [0, -1, 1.5, Number.NaN, 2_147_483_648]) {
		expect(() => runLeaseHeartbeat({ ...options, leaseMs })).toThrow('Invalid lease duration.');
	}

	for (const intervalMs of [0, 1.5, 34]) {
		expect(() => runLeaseHeartbeat({ ...options, leaseMs: 100, intervalMs })).toThrow(
			'at most a third of the lease',
		);
	}
});

test('renews one at a time, and a confirmation waits for the renewal in flight', async () => {
	const control = controlledRenewals();

	const heartbeat = runLeaseHeartbeat({ ...control, leaseMs: 60_000, intervalMs: 2 });

	const first = await control.started(1);

	const confirmed = heartbeat.confirm();

	// More intervals pass, but neither the heartbeat nor the confirmation overlaps the first.
	await Bun.sleep(10);
	expect(control.calls.map((call) => call.purpose)).toEqual(['heartbeat']);
	// The confirmation's renewal is the next one, ahead of the intervals that passed meanwhile.
	first.resolve(true);
	(await control.started(2)).resolve(true);
	expect(await confirmed).toBe(true);
	expect(control.calls.slice(0, 2).map((call) => call.purpose)).toEqual(['heartbeat', 'fence']);
	const stopping = heartbeat.stop();

	control.calls.at(-1)?.reply.resolve(true);
	await stopping;
	const count = control.calls.length;

	await Bun.sleep(10);
	expect(control.calls).toHaveLength(count);
	expect(control.losses).toEqual([]);
	expect(heartbeat.lost).toBeUndefined();
});

test('a renewal slower than the interval is followed at once by the next, never overlapped', async () => {
	const control = controlledRenewals();

	const heartbeat = runLeaseHeartbeat({ ...control, leaseMs: 60_000, intervalMs: 20 });

	const slow = await control.started(1);

	// An interval passes while the first renewal is in flight; it starts nothing yet.
	await Bun.sleep(30);
	expect(control.calls).toHaveLength(1);
	slow.resolve(true);

	// Within microtasks, where no interval can fire: the settling renewal starts the next.
	for (let hop = 0; hop < 20 && control.calls.length < 2; hop++) {
		await Promise.resolve();
	}

	expect(control.calls).toHaveLength(2);
	const stopping = heartbeat.stop();

	control.calls.at(-1)?.reply.resolve(true);
	await stopping;
	expect(control.losses).toEqual([]);
});

test('a lease another owner holds is reported once; confirming then renews nothing', async () => {
	const control = controlledRenewals();

	const heartbeat = runLeaseHeartbeat({ ...control, leaseMs: 60_000, intervalMs: 2 });

	(await control.started(1)).resolve(false);
	await heartbeat.stop();
	expect(control.losses).toEqual([{ reason: 'lost' }]);
	expect(await heartbeat.confirm()).toBe(false);
	expect(control.calls).toHaveLength(1);
	expect(heartbeat.lost).toEqual({ reason: 'lost' });
});

test('a renewal that hangs past the lease expires it, and its late answer changes nothing', async () => {
	const control = controlledRenewals();

	const expired = Promise.withResolvers<void>();

	const heartbeat = runLeaseHeartbeat({
		...control,
		leaseMs: 30,
		onLost: (loss) => {
			control.onLost(loss);
			expired.resolve();
		},
	});

	const hanging = await control.started(1);

	await expired.promise;
	hanging.resolve(false);
	await heartbeat.stop();
	expect(control.losses).toEqual([{ reason: 'expired' }]);
});

test('stopping waits for the renewal in flight and still reports its failure', async () => {
	const control = controlledRenewals();

	const heartbeat = runLeaseHeartbeat({ ...control, leaseMs: 60_000, intervalMs: 2 });

	const pending = await control.started(1);

	const stopping = heartbeat.stop();

	const failure = new Error('renewal failed');

	pending.reject(failure);
	await stopping;
	expect(control.losses).toEqual([{ reason: 'failed', error: failure }]);
});

test('simultaneous confirmations serialize and shutdown drains the active one', async () => {
	const control = controlledRenewals();

	const heartbeat = runLeaseHeartbeat({ ...control, leaseMs: 60_000 });

	const first = heartbeat.confirm();

	const second = heartbeat.confirm();

	await Bun.sleep(1);
	expect(control.calls).toHaveLength(1);
	(await control.started(1)).resolve(true);
	expect(await first).toBe(true);
	const pending = await control.started(2);

	const stopping = heartbeat.stop();

	pending.resolve(false);
	expect(await second).toBe(false);
	await stopping;
	expect(control.losses).toEqual([{ reason: 'lost' }]);
	expect(control.calls).toHaveLength(2);
});

test('a late successful fence expires synchronously even before timers run', async () => {
	let now = 0;

	const control = controlledRenewals();

	const heartbeat = runLeaseHeartbeat({ ...control, leaseMs: 60_000, now: () => now });

	const confirmed = heartbeat.confirm();

	const pending = await control.started(1);

	now = 60_001;
	pending.resolve(true);
	expect(await confirmed).toBe(false);
	await heartbeat.stop();
	expect(control.losses).toEqual([{ reason: 'expired' }]);
});

test('shutdown cancels queued confirmations without another renewal', async () => {
	const control = controlledRenewals();

	const heartbeat = runLeaseHeartbeat({ ...control, leaseMs: 60_000 });

	const first = heartbeat.confirm();

	const pending = await control.started(1);

	const queued = heartbeat.confirm();

	const stopping = heartbeat.stop();

	pending.resolve(true);
	await stopping;
	expect(await first).toBe(true);
	expect(await queued).toBe(false);
	expect(control.calls).toHaveLength(1);
});
