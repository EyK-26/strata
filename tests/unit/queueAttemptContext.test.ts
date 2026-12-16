import { expect, test } from 'bun:test';

import { type LogContext, runWithLogger } from '@getstrata/core/logging/logger';
import { Job, type JobContext } from '@getstrata/core/queue';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';

const jobRegistry = new JobRegistry();

import { runQueueJob } from '@getstrata/core/queue/jobRunner';
import type { QueueServices } from '@getstrata/core/queue/queueServices';

for (const inline of [false, true]) {
	test(`${inline ? 'inline' : 'Streams'} failure logs identify each attempt and actual next delay`, async () => {
		const registry = new JobRegistry();

		const failure = new Error('confidential application error');

		const name = 'failed-attempt';

		const jobId = 'queue:stable-id';

		registry.register(
			name,
			() =>
				new (class extends Job {
					override readonly backoffMs = 1000;
					async handle() {
						throw failure;
					}
				})(),
		);

		let envelope = { name, jobId, payload: { privateValue: 'confidential payload' }, attempts: 0 };

		const logs: Array<{ level: string; message: string; context?: LogContext }> = [];

		const log = (level: string) => (message: string, context?: LogContext) =>
			logs.push({ level, message, context });

		const random = [0, 0.5].values();

		const delays: number[] = [];

		const services: Pick<QueueServices, 'runAttempt' | 'recordFailure'> = {
			runAttempt: (_job, context, work) => work(context),
			async recordFailure(input) {
				return {
					id: 1,
					job_name: input.jobName,
					job_id: input.jobId ?? null,
					payload: input.payload,
					exception: input.exception,
					failed_at: new Date(),
				};
			},
		};

		await runWithLogger(
			{ debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') },
			async () => {
				const run = () =>
					runQueueJob(envelope, services, registry, {
						inline,
						random: () => random.next().value ?? 0,
						deferRetry: inline
							? undefined
							: async (next, delayMs) => {
									envelope = { ...envelope, attempts: next.attempts ?? 0 };
									delays.push(delayMs);
								},
					});

				if (!inline) {
					await run();
					await run();
				}

				await expect(run()).rejects.toBe(failure);
			},
		);
		expect(delays).toEqual(inline ? [] : [750, 1750]);
		expect(logs).toEqual([
			{
				level: 'debug',
				message: 'Queue job attempt failed',
				context: { jobName: name, jobId, attempt: 1, nextDelayMs: inline ? 0 : 750 },
			},
			{
				level: 'debug',
				message: 'Queue job attempt failed',
				context: { jobName: name, jobId, attempt: 2, nextDelayMs: inline ? 0 : 1750 },
			},
			{
				level: 'error',
				message: 'Queue job failed',
				context: { jobName: name, jobId, attempt: 3, nextDelayMs: null },
			},
		]);
	});
}

test('retry jitter retains zero and positive minimum delays and leaves invalid delays for transport validation', async () => {
	for (const [backoffMs, expected] of [
		[0, 0],
		[1, 1],
		[1.5, 1.5],
		[-1, -1],
		[Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
	] as const) {
		const registry = new JobRegistry();

		const name = 'retry';

		registry.register(
			name,
			() =>
				new (class extends Job {
					override readonly backoffMs = backoffMs;
					async handle() {
						throw new Error('failed');
					}
				})(),
		);
		const delays: number[] = [];

		await runQueueJob(
			{ name, payload: {} },
			{
				runAttempt: (_job, context, work) => work(context),
				recordFailure: () => {
					throw new Error('unexpected terminal failure');
				},
			},
			registry,
			{
				random: () => 0,
				deferRetry: async (_next, delayMs) => {
					delays.push(delayMs);
				},
			},
		);
		expect(delays).toEqual([expected]);
	}
});

test('one-based attempts share logical identity across synchronous retries', async () => {
	const seen: JobContext[] = [];

	class Retry extends Job {
		override readonly maxAttempts = 3;
		override readonly backoffMs = 0;
		override async handle(_payload: object, context?: JobContext) {
			if (!context) {
				throw new Error('Missing execution context');
			}

			seen.push(context);

			if (seen.length < 3) {
				throw new Error('transient');
			}
		}
	}

	const name = `attempt-${crypto.randomUUID()}`;

	jobRegistry.register(name, () => new Retry());
	const failures: unknown[] = [];

	const failedJobs: Pick<QueueServices, 'recordFailure' | 'runAttempt'> = {
		runAttempt: (_envelope, context, work) => work(context),
		async recordFailure(record) {
			failures.push(record);

			return {
				id: 1,
				job_name: record.jobName,
				job_id: record.jobId ?? null,
				payload: record.payload,
				exception: record.exception,
				failed_at: new Date(),
			};
		},
	};

	await runQueueJob({ name, payload: {} }, failedJobs, jobRegistry);
	expect(seen.map((context) => context.attempt)).toEqual([1, 2, 3]);
	expect(new Set(seen.map((context) => context.jobId)).size).toBe(1);
	expect(new Set(seen.map((context) => context.signal)).size).toBe(1);
	expect(failures).toEqual([]);
});
