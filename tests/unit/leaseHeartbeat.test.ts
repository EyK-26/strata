import { afterEach, beforeEach, expect, jest, spyOn, test } from 'bun:test';

import {
	runDueScheduledTasks,
	Schedule,
	SchedulerLeaseLostError,
	type SchedulerLeaseStore,
	SchedulerRunError,
} from '@getstrata/core/scheduler/schedule';

import {
	type LeaseLoss,
	type LeaseRenewalPurpose,
	runLeaseHeartbeat,
} from '../../src/core/runtime/leaseHeartbeat';

/** Renewals that settle only when the test says so. */
function controlledRenewals() {
	const calls: { purpose: LeaseRenewalPurpose; reply: PromiseWithResolvers<boolean> }[] = [];

	const losses: LeaseLoss[] = [];

	return {
		calls,
		losses,
		reply(index: number) {
			const call = calls[index];

			if (!call) {
				throw new Error(`Missing renewal ${index + 1}.`);
			}

			return call.reply;
		},
		renew: (purpose: LeaseRenewalPurpose) => {
			const reply = Promise.withResolvers<boolean>();

			calls.push({ purpose, reply });

			return reply.promise;
		},
		onLost: (loss: LeaseLoss) => losses.push(loss),
	};
}

/** Process the reply and the continuations waiting for its renewal. */
async function settleReply() {
	await Promise.resolve();
	await Promise.resolve();
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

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

test('a confirmation waits for the current heartbeat and takes precedence over a deferred tick', async () => {
	const control = controlledRenewals();

	const heartbeat = runLeaseHeartbeat({ ...control, leaseMs: 100, intervalMs: 10 });

	jest.advanceTimersByTime(10);
	const confirmed = heartbeat.confirm();

	jest.advanceTimersByTime(20);
	expect(control.calls.map((call) => call.purpose)).toEqual(['heartbeat']);
	control.reply(0).resolve(true);
	await settleReply();
	expect(control.calls.map((call) => call.purpose)).toEqual(['heartbeat', 'fence']);
	control.reply(1).resolve(true);
	expect(await confirmed).toBe(true);
	await heartbeat.stop();
	expect(jest.getTimerCount()).toBe(0);
	expect(control.losses).toEqual([]);
});

test.each([2, 4])('%i simultaneous confirmations serialize individually', async (count) => {
	const control = controlledRenewals();

	const heartbeat = runLeaseHeartbeat({ ...control, leaseMs: 100 });

	const confirmations = Array.from({ length: count }, () => heartbeat.confirm());

	await settleReply();
	for (let index = 0; index < count; index++) {
		expect(control.calls).toHaveLength(index + 1);
		control.reply(index).resolve(true);
		expect(await confirmations[index]).toBe(true);
	}

	await heartbeat.stop();
	expect(jest.getTimerCount()).toBe(0);
	expect(control.losses).toEqual([]);
});

test.each(['heartbeat', 'fence'] as const)(
	'a tick due during a %s renewal follows it immediately without overlapping',
	async (purpose) => {
		const control = controlledRenewals();

		const heartbeat = runLeaseHeartbeat({ ...control, leaseMs: 100, intervalMs: 10 });

		if (purpose === 'fence') {
			void heartbeat.confirm();
		} else {
			jest.advanceTimersByTime(10);
		}

		jest.advanceTimersByTime(10);
		expect(control.calls.map((call) => call.purpose)).toEqual([purpose]);
		control.reply(0).resolve(true);
		await settleReply();
		expect(control.calls.map((call) => call.purpose)).toEqual([purpose, 'heartbeat']);
		control.reply(1).resolve(true);
		await heartbeat.stop();
		expect(jest.getTimerCount()).toBe(0);
		expect(control.losses).toEqual([]);
	},
);

test('a lease another owner holds is reported once, and later confirmations renew nothing', async () => {
	const control = controlledRenewals();

	const heartbeat = runLeaseHeartbeat({ ...control, leaseMs: 100 });

	const active = heartbeat.confirm();

	const pending = heartbeat.confirm();

	control.reply(0).resolve(false);
	expect(await active).toBe(false);
	expect(await pending).toBe(false);
	expect(await heartbeat.confirm()).toBe(false);
	await heartbeat.stop();
	expect(control.calls).toHaveLength(1);
	expect(control.losses).toEqual([{ reason: 'lost' }]);
	expect(heartbeat.lost).toEqual({ reason: 'lost' });
	expect(jest.getTimerCount()).toBe(0);
});

test.each(['success', 'rejection'] as const)(
	'after expiry the first loss stands even if a pending renewal settles with %s',
	async (result) => {
		const control = controlledRenewals();

		const heartbeat = runLeaseHeartbeat({ ...control, leaseMs: 100 });

		const pending = heartbeat.confirm();

		const stopping = heartbeat.stop();

		jest.advanceTimersByTime(100);
		expect(control.losses).toEqual([{ reason: 'expired' }]);

		if (result === 'success') {
			control.reply(0).resolve(true);
		} else {
			control.reply(0).reject(new Error('late rejection'));
		}

		expect(await pending).toBe(false);
		await stopping;
		expect(control.losses).toEqual([{ reason: 'expired' }]);
		expect(jest.getTimerCount()).toBe(0);
	},
);

test('stopping waits for the active renewal and makes all queued confirmations settle', async () => {
	const control = controlledRenewals();

	const heartbeat = runLeaseHeartbeat({ ...control, leaseMs: 100 });

	const confirmations = Array.from({ length: 4 }, () => heartbeat.confirm());

	let stopped = false;

	const stopping = heartbeat.stop().then(() => {
		stopped = true;
	});

	await settleReply();
	expect(stopped).toBe(false);
	expect(control.calls).toHaveLength(1);
	expect(jest.getTimerCount()).toBe(1);
	control.reply(0).resolve(true);
	await stopping;
	expect(await Promise.all(confirmations)).toEqual([true, false, false, false]);
	expect(await heartbeat.confirm()).toBe(false);
	expect(control.calls).toHaveLength(1);
	expect(jest.getTimerCount()).toBe(0);
});

test('stopping reports a timely renewal failure after the active renewal drains', async () => {
	const control = controlledRenewals();

	const heartbeat = runLeaseHeartbeat({ ...control, leaseMs: 100 });

	jest.advanceTimersByTime(66);
	const stopping = heartbeat.stop();

	const failure = new Error('renewal failed');

	control.reply(0).reject(failure);
	await stopping;
	expect(control.losses).toEqual([{ reason: 'failed', error: failure }]);
	expect(jest.getTimerCount()).toBe(0);
});

test.each([99, 100, 101])(
	'a successful reply after %i ms respects the 100 ms lease',
	async (at) => {
		let now = 0;

		const control = controlledRenewals();

		const heartbeat = runLeaseHeartbeat({ ...control, leaseMs: 100, now: () => now });

		const pending = heartbeat.confirm();

		// Only the monotonic clock advances, as when a paused event loop delivers I/O before timers.
		await settleReply();
		now = at;
		control.reply(0).resolve(true);
		expect(await pending).toBe(at < 100);
		await heartbeat.stop();
		expect(control.losses).toEqual(at < 100 ? [] : [{ reason: 'expired' }]);
		expect(jest.getTimerCount()).toBe(0);
	},
);

test('a successful renewal extends the deadline from send time and cannot bridge a gap', async () => {
	let now = 0;

	const control = controlledRenewals();

	const heartbeat = runLeaseHeartbeat({ ...control, leaseMs: 100, now: () => now });

	now = 40;
	const first = heartbeat.confirm();

	now = 99;
	control.reply(0).resolve(true);
	expect(await first).toBe(true);

	now = 100;
	const second = heartbeat.confirm();

	// The previous confirmation's deadline is 140. The second reply's own window ends at 200.
	now = 140;
	control.reply(1).resolve(true);
	expect(await second).toBe(false);
	expect(await heartbeat.confirm()).toBe(false);
	await heartbeat.stop();
	expect(control.calls).toHaveLength(2);
	expect(control.losses).toEqual([{ reason: 'expired' }]);
	expect(jest.getTimerCount()).toBe(0);
});

test.each(['lost reply', 'rejection'] as const)(
	'a late %s reports expiry even before the expiry timer runs',
	async (result) => {
		let now = 0;

		const control = controlledRenewals();

		const heartbeat = runLeaseHeartbeat({ ...control, leaseMs: 100, now: () => now });

		const pending = heartbeat.confirm();

		now = 101;

		if (result === 'lost reply') {
			control.reply(0).resolve(false);
		} else {
			control.reply(0).reject(new Error('late rejection'));
		}

		expect(await pending).toBe(false);
		await heartbeat.stop();
		expect(control.losses).toEqual([{ reason: 'expired' }]);
		expect(jest.getTimerCount()).toBe(0);
	},
);

test.each(['confirmation', 'periodic renewal', 'shutdown'] as const)(
	'%s observes an expired deadline before the expiry timer runs',
	async (operation) => {
		let now = 0;

		const control = controlledRenewals();

		const heartbeat = runLeaseHeartbeat({ ...control, leaseMs: 100, now: () => now });

		now = 101;

		if (operation === 'confirmation') {
			expect(await heartbeat.confirm()).toBe(false);
		} else if (operation === 'periodic renewal') {
			jest.advanceTimersByTime(33);
		} else {
			await heartbeat.stop();
		}

		expect(control.calls).toHaveLength(0);
		expect(control.losses).toEqual([{ reason: 'expired' }]);
		await heartbeat.stop();
		expect(jest.getTimerCount()).toBe(0);
	},
);

test('scheduler assertions serialize and a late assertion cannot authorize the next effect', async () => {
	let now = 0;

	const clock = spyOn(performance, 'now').mockImplementation(() => now);

	const control = controlledRenewals();

	const outcomes: string[] = [];

	const store: SchedulerLeaseStore = {
		acquire: async () => true,
		renew: () => control.renew('fence'),
		complete: async () => {
			outcomes.push('completed');

			return true;
		},
		fail: async () => {
			outcomes.push('failed');

			return true;
		},
		release: async () => {},
	};

	const schedule = new Schedule().command('* * * * *', 'fenced', async (context) => {
		now = 10;
		const first = context.assertOwnership();

		const second = context.assertOwnership().then(() => outcomes.push('late effect'));

		await settleReply();
		expect(control.calls).toHaveLength(1);
		now = 99;
		control.reply(0).resolve(true);
		await first;
		outcomes.push('confirmed effect');

		now = 110;
		control.reply(1).resolve(true);
		const loss: unknown = await second.catch((error: unknown) => error);

		expect(loss).toBeInstanceOf(SchedulerLeaseLostError);
		expect(context.signal.reason).toBe(loss);
		throw loss;
	});

	try {
		await expect(
			runDueScheduledTasks(schedule, new Date(), {
				coordination: 'single-runner',
				namespace: 'test:fenced',
				leaseStore: store,
				leaseMs: 100,
			}),
		).rejects.toBeInstanceOf(SchedulerRunError);
		expect(outcomes).toEqual(['confirmed effect', 'failed']);
		expect(jest.getTimerCount()).toBe(0);
	} finally {
		clock.mockRestore();
	}
});
