import { expect, test } from 'bun:test';

import { createInProcessCronResource } from '@getstrata/bootstrap/inProcessCron';
import { createApplication } from '@getstrata/core/runtime/application';
import {
	runDueScheduledTasks,
	Schedule,
	SchedulerLeaseLostError,
	type SchedulerLeaseStore,
	SchedulerRunError,
} from '@getstrata/core/scheduler/schedule';

import { SingleRunnerLeaseStore } from '../../src/core/scheduler/leases';
import { bounded, deferred, pending } from '../fixtures/applicationOwnershipSupport';

const now = new Date('2026-06-15T12:30:00Z');

test('a tick runs every due task in order and reports all original handler failures', async () => {
	const first = new Error('first task failed');

	const second = { reason: 'async rejection' };

	const order: string[] = [];

	const store = new SingleRunnerLeaseStore();

	let attempts = 0;

	const schedule = new Schedule()
		.command('* * * * *', 'first', () => {
			order.push('first');

			if (++attempts === 1) {
				throw first;
			}
		})
		.command('* * * * *', 'second', async () => {
			order.push('second');

			throw second;
		})
		.command('* * * * *', 'later', () => {
			order.push('later');
		})
		.command('0 0 1 1 *', 'not-due', () => {
			throw new Error('not due');
		});

	const options = {
		coordination: 'single-runner' as const,
		namespace: 'test:schedule',
		leaseStore: store,
	};

	const failure = await runDueScheduledTasks(schedule, now, options).catch(
		(error: unknown) => error,
	);

	expect(order).toEqual(['first', 'second', 'later']);
	expect(failure).toBeInstanceOf(AggregateError);
	expect((failure as AggregateError).errors).toEqual([first, second]);
	expect((failure as AggregateError).errors[0]).toBe(first);
	expect((failure as AggregateError).errors[1]).toBe(second);

	order.length = 0;
	// A failed occurrence was attempted: running the same minute again starts nothing.
	expect(await runDueScheduledTasks(schedule, now, options)).toBe(0);
	expect(order).toEqual([]);

	// A deliberate retry runs only the failed tasks; the completed one keeps its record.
	const retry = await runDueScheduledTasks(schedule, now, { ...options, retryFailed: true }).catch(
		(error: unknown) => error,
	);

	expect(order).toEqual(['first', 'second']);
	expect(retry).toBeInstanceOf(AggregateError);
	expect((retry as AggregateError).errors).toEqual([second]);
	order.length = 0;
	// The retried success is complete; the failure stays retryable.
	expect(
		await runDueScheduledTasks(schedule, now, { ...options, retryFailed: true }).catch(
			(error: unknown) => (error as SchedulerRunError).failedTasks,
		),
	).toEqual(['second']);
	expect(order).toEqual(['second']);
});

test('claim and cleanup errors do not starve later due tasks', async () => {
	const claimFailure = new Error('claim failed');

	const handlerFailure = new AggregateError([new Error('inner')], 'application aggregate');

	const recordFailure = new Error('failure record failed');

	const completionFailure = new Error('completion failed');

	const order: string[] = [];

	const completed: string[] = [];

	const failed: string[] = [];

	const store: SchedulerLeaseStore = {
		async acquire(lease) {
			if (lease.taskId === 'blocked') {
				return false;
			}

			if (lease.taskId === 'claim') {
				throw claimFailure;
			}

			return true;
		},
		renew: async () => true,
		async complete(lease) {
			if (lease.taskId === 'completion') {
				throw completionFailure;
			}

			completed.push(lease.taskId);

			return true;
		},
		async fail(lease) {
			failed.push(lease.taskId);

			if (lease.taskId === 'handler') {
				throw recordFailure;
			}

			return true;
		},
		release: async () => {
			throw new Error('A started occurrence is recorded, not released.');
		},
	};

	const schedule = new Schedule();

	for (const name of ['blocked', 'claim', 'handler', 'completion', 'later']) {
		schedule.command('* * * * *', name, () => {
			order.push(name);

			if (name === 'handler') {
				throw handlerFailure;
			}
		});
	}

	const failure = await runDueScheduledTasks(schedule, now, {
		coordination: 'single-runner',
		namespace: 'test:schedule',
		leaseStore: store,
	}).catch((error: unknown) => error);

	expect(order).toEqual(['handler', 'completion', 'later']);
	expect(completed).toEqual(['later']);
	expect(failed).toEqual(['handler', 'completion']);
	expect(failure).toBeInstanceOf(AggregateError);
	const causes = (failure as AggregateError).errors;

	expect(causes).toHaveLength(4);
	const names = (failure as SchedulerRunError).failedTasks;

	expect(failure).toBeInstanceOf(SchedulerRunError);
	expect(names).toEqual(['claim', 'handler', 'handler', 'completion']);
	expect(Object.isFrozen(names)).toBe(true);
	expect(Object.isFrozen(schedule.tasksList()[0])).toBe(true);
	expect(Object.getOwnPropertyDescriptor(failure, 'failedTasks')).toMatchObject({
		enumerable: false,
		configurable: false,
		writable: false,
	});
	expect(causes[0]).toBe(claimFailure);
	expect(causes[1]).toBe(handlerFailure);
	expect(causes[2]).toBe(recordFailure);
	expect(causes[3]).toBe(completionFailure);
});

test('lease loss preserves its cause and lets later tasks run', async () => {
	const cause = new Error('renewal unavailable');

	const order: string[] = [];

	const store: SchedulerLeaseStore = {
		acquire: async () => true,
		async renew(lease) {
			if (lease.taskId === 'lost') {
				throw cause;
			}

			return true;
		},
		complete: async () => true,
		async fail(lease) {
			order.push(`fail:${lease.taskId}`);

			return false;
		},
		release: async () => {},
	};

	let signal: AbortSignal | undefined;

	const schedule = new Schedule()
		.command('* * * * *', 'lost', async (context) => {
			signal = context.signal;
			await context.assertOwnership();
		})
		.command('* * * * *', 'later', (context) => {
			expect(context.signal.aborted).toBe(false);
			order.push('later');
		});

	const failure = await runDueScheduledTasks(schedule, now, {
		coordination: 'single-runner',
		namespace: 'test:schedule',
		leaseStore: store,
	}).catch((error: unknown) => error);

	expect(order).toEqual(['fail:lost', 'later']);
	expect(signal?.aborted).toBe(true);
	expect(failure).toBeInstanceOf(AggregateError);
	expect((failure as AggregateError).errors).toHaveLength(1);
	const lost = (failure as AggregateError).errors[0];

	expect(lost).toBeInstanceOf(SchedulerLeaseLostError);
	expect(lost.cause).toBe(cause);
	expect(signal?.reason).toBe(lost);
});

test('cancellation awaits cleanup and stops further admission', async () => {
	const admission = new AbortController();

	const failure = new Error('failed before stop');

	const releasing = deferred(),
		release = deferred();

	const order: string[] = [];

	const store: SchedulerLeaseStore = {
		acquire: async () => true,
		renew: async () => true,
		complete: async () => true,
		async fail() {
			releasing.resolve();
			await release.promise;
			order.push('released');

			return true;
		},
		release: async () => {},
	};

	const schedule = new Schedule()
		.command('* * * * *', 'first', () => {
			order.push('first');
			admission.abort();

			throw failure;
		})
		.command('* * * * *', 'not-admitted', () => {
			order.push('not-admitted');
		});

	const running = runDueScheduledTasks(schedule, now, {
		coordination: 'single-runner',
		namespace: 'test:schedule',
		leaseStore: store,
		signal: admission.signal,
	}).catch((error: unknown) => error);

	try {
		await bounded(releasing.promise, 'lease cleanup');
		await pending(running);
		expect(order).toEqual(['first']);
		release.resolve();
		const result = await bounded(running, 'cancelled tick');

		expect(result).toBeInstanceOf(AggregateError);
		expect((result as AggregateError).errors).toEqual([failure]);
		expect(order).toEqual(['first', 'released']);
	} finally {
		release.resolve();
		await running;
	}
});

test('in-process cron reports failures without rejecting after later work and drains on stop', async () => {
	type CronHandler = () => void | Promise<void>;

	const originalCron = Bun.cron;

	const runtime = Bun as { cron: typeof Bun.cron };

	let tick: CronHandler | undefined;

	let stops = 0;

	const register = (expression: string, handler: CronHandler) => {
		tick = handler;
		const job = {
			cron: expression,
			stop() {
				stops++;

				return job;
			},
			ref: () => job,
			unref: () => job,
		};

		return job;
	};

	runtime.cron = Object.assign(register, {
		parse: originalCron.parse,
		remove: originalCron.remove,
	}) as unknown as typeof Bun.cron;
	const entered = deferred(),
		release = deferred();

	const failure = new Error('cron task failed');

	const order: string[] = [];

	let activeSignal: AbortSignal | undefined;

	const schedule = new Schedule()
		.command('* * * * *', 'first', () => {
			order.push('first');

			throw failure;
		})
		.command('* * * * *', 'later', async (context) => {
			activeSignal = context.signal;
			order.push('later');
			entered.resolve();
			await release.promise;
			order.push('finished');
		})
		.command('* * * * *', 'not-admitted', () => {
			order.push('not-admitted');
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
							namespace: 'test:scheduler-failure-isolation',
						}),
					);
				},
			},
		],
	});

	let running: Promise<unknown> | undefined;

	try {
		await app.start();

		if (!tick) {
			throw new Error('Native cron callback was not registered');
		}

		const callback = tick;

		running = Promise.resolve(callback()).catch((error: unknown) => error);
		await bounded(entered.promise, 'later cron task');
		await pending(running);
		const stopping = app.stop();

		await pending(stopping);
		expect(stops).toBe(1);
		expect(activeSignal?.aborted).toBe(false);
		expect(order).toEqual(['first', 'later']);
		release.resolve();
		const result = await bounded(running, 'cron tick');

		expect(result).toBeUndefined();
		expect((await bounded(stopping, 'cron drain')).successful).toBe(true);
		await callback();
		expect(order).toEqual(['first', 'later', 'finished']);
	} finally {
		release.resolve();
		await running;
		await app.stop();
		runtime.cron = originalCron;
	}
});

// Bun.cron only supports minute intervals. Drive the same fire-and-forget callback
// from two native timer turns so an unhandled rejection kills the child immediately.
test('a rejected in-process occurrence is reported and the Bun host survives the next tick', async () => {
	const source = `
 import { registerInProcessScheduleRunner } from '${import.meta.dir}/../../src/core/scheduler/osCron';
 let runs=0;
 registerInProcessScheduleRunner(async () => {
 if (++runs===1) throw new Error('first occurrence failed');
 console.log('continued');
 }, undefined, (_, tick) => {
 setTimeout(() => { void tick(); setTimeout(() => void tick(), 0); }, 0);
 return {unref() { return this }};
 });
 `;

	const child = Bun.spawn([process.execPath, '-e', source], { stdout: 'pipe', stderr: 'pipe' });

	const [status, out, err] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);

	expect(status).toBe(0);
	expect(out.trim()).toBe('continued');
	expect(err).toContain('In-process scheduler occurrence failed');
});

test('default in-process diagnostics name only failed tasks without disclosing error details', async () => {
	const source = `
import { registerInProcessScheduleRunner } from '${import.meta.dir}/../../src/core/scheduler/osCron';
import { Schedule, runDueScheduledTasks } from '${import.meta.dir}/../../src/core/scheduler/schedule';
const schedule = new Schedule()
.command('* * * * *','send-receipts',()=>{throw new Error('confidential first detail')})
.command('* * * * *','health-probe',()=>{})
.command('* * * * *','refresh-index',async()=>{throw new Error('confidential second detail')});
let fire;
registerInProcessScheduleRunner(async()=>{ await runDueScheduledTasks(schedule,new Date(),{coordination:'single-runner',namespace:'test-diagnostics'}) },undefined,(_,tick)=>{
fire=tick;
return {unref(){return this}};
});
await fire();
`;

	const child = Bun.spawn([process.execPath, '-e', source], { stdout: 'pipe', stderr: 'pipe' });

	const [status, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);

	expect(status).toBe(0);
	expect(JSON.parse(err)).toMatchObject({
		message: 'In-process scheduler occurrence failed',
		failedTasks: ['send-receipts', 'refresh-index'],
		diagnostics: [
			{ taskName: 'send-receipts', stage: 'handler', errorName: 'Error' },
			{ taskName: 'refresh-index', stage: 'handler', errorName: 'Error' },
		],
	});
	expect(err).not.toContain('confidential');
});
