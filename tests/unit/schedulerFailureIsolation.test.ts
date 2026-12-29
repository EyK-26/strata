import { expect, test } from 'bun:test';

import {
	runDueScheduledTasks,
	Schedule,
	SchedulerLeaseLostError,
	SchedulerRunError,
} from '#core/scheduler/schedule';

import { bounded, deferred, pending } from '../fixtures/applicationOwnershipSupport';
import { stubRuns } from '../helpers/scheduledRuns';

const now = new Date('2026-06-15T12:30:00Z');

test('a tick runs every due task in order and reports all original handler failures', async () => {
	const first = new Error('first task failed');

	const second = { reason: 'async rejection' };

	const order: string[] = [];

	const schedule = new Schedule()
		.command('* * * * *', 'first', () => {
			order.push('first');

			throw first;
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

	const failure = await runDueScheduledTasks(schedule, now, { runs: stubRuns() }).catch(
		(error: unknown) => error,
	);

	expect(order).toEqual(['first', 'second', 'later']);
	expect(failure).toBeInstanceOf(AggregateError);
	expect((failure as AggregateError).errors).toEqual([first, second]);
	expect((failure as AggregateError).errors[0]).toBe(first);
	expect((failure as AggregateError).errors[1]).toBe(second);
});

test('claim and cleanup errors do not starve later due tasks', async () => {
	const claimFailure = new Error('claim failed');

	const handlerFailure = new AggregateError([new Error('inner')], 'application aggregate');

	const recordFailure = new Error('failure record failed');

	const completionFailure = new Error('completion failed');

	const order: string[] = [];

	const finished: string[] = [];

	const runs = stubRuns({
		async claim(task, due) {
			if (task === 'claim') {
				throw claimFailure;
			}

			return task === 'blocked' ? undefined : { task, occurrence: due[0] as number, token: 'stub' };
		},
		async finish({ task }) {
			finished.push(task);

			// 'handler' cannot be recorded as failed; 'completion' cannot be recorded as done.
			if (task === 'handler') {
				throw recordFailure;
			}

			if (task === 'completion' && finished.filter((name) => name === task).length === 1) {
				throw completionFailure;
			}

			return true;
		},
		release: async () => {
			throw new Error('A started occurrence is finished, not released.');
		},
	});

	const schedule = new Schedule();

	for (const name of ['blocked', 'claim', 'handler', 'completion', 'later']) {
		schedule.command('* * * * *', name, () => {
			order.push(name);

			if (name === 'handler') {
				throw handlerFailure;
			}
		});
	}

	const failure = await runDueScheduledTasks(schedule, now, { runs }).catch(
		(error: unknown) => error,
	);

	expect(order).toEqual(['handler', 'completion', 'later']);
	expect(finished).toEqual(['handler', 'completion', 'completion', 'later']);
	expect(failure).toBeInstanceOf(AggregateError);
	const causes = (failure as AggregateError).errors;

	expect(causes).toHaveLength(4);
	const names = (failure as SchedulerRunError).failedTasks;

	expect(failure).toBeInstanceOf(SchedulerRunError);
	expect(names).toEqual(['claim', 'handler', 'handler', 'completion']);
	expect(Object.isFrozen(names)).toBe(true);
	expect(Object.isFrozen(schedule.tasksList()[0])).toBe(true);

	for (const detail of ['failedTasks', 'diagnostics']) {
		expect(Object.getOwnPropertyDescriptor(failure, detail)).toMatchObject({
			enumerable: false,
			configurable: false,
			writable: false,
		});
	}

	expect(causes[0]).toBe(claimFailure);
	expect(causes[1]).toBe(handlerFailure);
	expect(causes[2]).toBe(recordFailure);
	expect(causes[3]).toBe(completionFailure);
});

test('lease loss preserves its cause and lets later tasks run', async () => {
	const cause = new Error('renewal unavailable');

	const order: string[] = [];

	const runs = stubRuns({
		async renew({ task }) {
			if (task === 'lost') {
				throw cause;
			}

			return true;
		},
		async finish({ task }) {
			order.push(`finish:${task}`);

			return task !== 'lost';
		},
	});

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

	const failure = await runDueScheduledTasks(schedule, now, { runs }).catch(
		(error: unknown) => error,
	);

	expect(order).toEqual(['finish:lost', 'later', 'finish:later']);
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

	const runs = stubRuns({
		async finish() {
			releasing.resolve();
			await release.promise;
			order.push('released');

			return true;
		},
	});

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
		runs,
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

test('diagnostics name each failed task without its error text', async () => {
	const schedule = new Schedule()
		.command('* * * * *', 'send-receipts', () => {
			throw new Error('confidential first detail');
		})
		.command('* * * * *', 'health-probe', () => {})
		.command('* * * * *', 'refresh-index', async () => {
			throw new Error('confidential second detail');
		});

	const failure = await runDueScheduledTasks(schedule, now, { runs: stubRuns() }).catch(
		(error: unknown) => error,
	);

	const { diagnostics } = failure as SchedulerRunError;

	expect(diagnostics).toMatchObject([
		{ taskName: 'send-receipts', stage: 'handler', errorName: 'Error' },
		{ taskName: 'refresh-index', stage: 'handler', errorName: 'Error' },
	]);
	expect(JSON.stringify(diagnostics)).not.toContain('confidential');
});
