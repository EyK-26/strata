import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { createInProcessCronResource } from '@getstrata/bootstrap/inProcessCron';
import { createApplication } from '@getstrata/core/runtime/application';
import { RedisSchedulerLeaseStore, Schedule } from '@getstrata/core/scheduler/schedule';

type CronHandler = () => void | Promise<void>;

const nativeCron = Bun.cron;

const runtime = Bun as { cron: typeof Bun.cron };

/** Replaces only the native clock registration; parsing stays native so the schedule is real. */
function captureNativeCron(): { handlers: CronHandler[]; stopped: () => number } {
	const handlers: CronHandler[] = [];

	let stops = 0;

	const register = (_expression: string, handler: CronHandler) => {
		handlers.push(handler);
		const job = {
			cron: _expression,
			stop: () => {
				stops++;

				return job;
			},
			ref: () => job,
			unref: () => job,
		};

		return job;
	};

	runtime.cron = Object.assign(register, {
		parse: nativeCron.parse,
		remove: nativeCron.remove,
	}) as unknown as typeof Bun.cron;

	return { handlers, stopped: () => stops };
}

afterEach(() => {
	runtime.cron = nativeCron;
});

describe('in-process cron resource', () => {
	test('each tick runs due tasks until application stop closes admission and drains', async () => {
		const native = captureNativeCron();

		const runs: string[] = [];

		let release: (() => void) | undefined;

		const schedule = new Schedule().command('* * * * *', 'tick', async (context) => {
			runs.push(context.taskName);
			await new Promise<void>((resolve) => {
				release = resolve;
			});
		});

		const app = createApplication({
			providers: [
				{
					name: 'cron',
					async setup(scope) {
						await scope.acquire(
							createInProcessCronResource(schedule, {
								coordination: 'single-runner',
								redisUrl: '',
								namespace: 'test:in-process-cron',
							}),
						);
					},
				},
			],
		});

		await app.start();
		expect(native.handlers).toHaveLength(1);
		const tick = native.handlers[0] as CronHandler;

		const running = tick();

		await Bun.sleep(0);
		expect(runs).toEqual(['tick']);

		let drained = false;

		const stopping = app.stop().then((result) => {
			drained = true;

			return result;
		});

		await Bun.sleep(5);
		expect(drained).toBe(false);
		expect(native.stopped()).toBe(1);

		release?.();
		await running;
		expect((await stopping).successful).toBe(true);

		await tick();
		expect(runs).toEqual(['tick']);
	});
});

test('Redis coordination without a Redis URL or a lease store fails when the cron is built', () => {
	for (const redisUrl of ['', '   ']) {
		expect(() =>
			createInProcessCronResource(new Schedule(), {
				coordination: 'redis',
				redisUrl,
				namespace: 'test:schedule',
			}),
		).toThrow('Redis scheduler coordination requires REDIS_URL.');
	}

	// A lease store the caller owns needs no URL.
	expect(
		createInProcessCronResource(new Schedule(), {
			coordination: 'redis',
			redisUrl: '',
			namespace: 'test:schedule',
			leaseStore: {
				acquire: async () => false,
				renew: async () => false,
				complete: async () => false,
				fail: async () => false,
				release: async () => {},
			},
		}).name,
	).toBe('scheduler.cron');
});

test('owned Redis lease store persists across idle ticks and closes on drain', async () => {
	const native = captureNativeCron();

	const close = spyOn(RedisSchedulerLeaseStore.prototype, 'close');

	const app = createApplication({
		providers: [
			{
				name: 'idle-cron',
				async setup(scope) {
					await scope.acquire(
						createInProcessCronResource(new Schedule(), {
							coordination: 'redis',
							redisUrl: 'redis://localhost:6379',
							namespace: 'idle-test',
						}),
					);
				},
			},
		],
	});

	await app.start();
	try {
		expect(native.handlers).toHaveLength(1);
		const [tick] = native.handlers;

		await tick?.();
		await tick?.();
	} finally {
		try {
			expect((await app.stop()).successful).toBe(true);
			expect(close).toHaveBeenCalledTimes(1);
		} finally {
			close.mockRestore();
		}
	}
	expect(native.stopped()).toBe(1);
});

test('ticks share one lease store, recover from a closed store and drain the replacement', async () => {
	const native = captureNativeCron();

	const stores: RedisSchedulerLeaseStore[] = [];

	const acquire = spyOn(RedisSchedulerLeaseStore.prototype, 'acquire').mockImplementation(
		async function (this: RedisSchedulerLeaseStore) {
			stores.push(this);

			if (stores.length === 2) {
				this.close();
				throw new Error('test lease unavailable');
			}

			return true;
		},
	);

	const complete = spyOn(RedisSchedulerLeaseStore.prototype, 'complete').mockResolvedValue(true);

	const log = spyOn(console, 'error').mockImplementation(() => {});

	let runs = 0;

	const schedule = new Schedule().command('* * * * *', 'retrying-work', () => {
		runs++;
	});

	const app = createApplication({
		providers: [
			{
				name: 'recovering-cron',
				async setup(scope) {
					await scope.acquire(
						createInProcessCronResource(schedule, {
							coordination: 'redis',
							redisUrl: 'redis://localhost:6379',
							namespace: 'lease-recovery',
						}),
					);
				},
			},
		],
	});

	try {
		await app.start();
		const [tick] = native.handlers;

		if (!tick) {
			throw new Error('cron callback missing');
		}

		await tick();
		expect(runs).toBe(1);
		await tick();
		expect(runs).toBe(1);
		expect(stores[0]).toBe(stores[1]);
		expect(stores[0]?.closed).toBe(true);
		expect(log).toHaveBeenCalledTimes(1);
		expect(log.mock.calls[0]?.[0]).toContain('retrying-work');
		await tick();
		await tick();
		expect(stores).toHaveLength(4);
		expect(stores[2]).not.toBe(stores[1]);
		expect(stores[2]).toBe(stores[3]);
		expect(stores[2]?.closed).toBe(false);
		expect(runs).toBe(3);
		expect(complete).toHaveBeenCalledTimes(3);
		expect((await app.stop()).successful).toBe(true);
		expect(stores[2]?.closed).toBe(true);
		await tick();
		expect(stores).toHaveLength(4);
	} finally {
		await app.stop();
		acquire.mockRestore();
		complete.mockRestore();
		log.mockRestore();
		for (const store of new Set(stores)) {
			if (!store.closed) {
				store.close();
			}
		}
	}
});
