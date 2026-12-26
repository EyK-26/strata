import { expect, test } from 'bun:test';

import { Logger, type LogLevel, runWithLogger } from '#core/logging/logger';
import { failedJobReason } from '#core/queue/failedJobService';
import { Job, type JobContext } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';

const jobRegistry = new JobRegistry();

import { runQueueJob } from '#core/queue/jobRunner';
import type { QueueServices } from '#core/queue/queueServices';

for (const inline of [false, true]) {
	test(`${inline ? 'inline' : 'Streams'} failure logs identify each attempt and actual next delay`, async () => {
		const registry = new JobRegistry();

		class LedgerUnavailableError extends Error {
			override readonly name = 'LedgerUnavailableError';
		}

		// A transport failure underneath an application error, as a real handler would throw it.
		const failure = new LedgerUnavailableError('confidential application error', {
			cause: Object.assign(new Error('password=confidential-secret'), {
				code: 'ERR_POSTGRES_CONNECTION_REFUSED',
			}),
		});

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

		const lines: string[] = [];

		// The default LOG_LEVEL is info: retried attempts must be visible at that level.
		const logger = new Logger('queue', {
			level: 'info',
			sink: { write: (line: string, _level: LogLevel) => void lines.push(line) },
		});

		const random = [0, 0.5].values();

		const delays: number[] = [];

		const services: Pick<QueueServices, 'runAttempt' | 'recordFailure'> = {
			runAttempt: (_job, context, work) => work(context),
			async recordFailure(input) {
				expect(failedJobReason(input.exception)).toBe('Job handler failed');
				expect(input.exception).toContain('confidential application error');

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

		await runWithLogger(logger, async () => {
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
		});
		expect(lines.every((line) => JSON.parse(line).reason === 'Job handler failed')).toBe(true);
		expect(delays).toEqual(inline ? [] : [750, 1750]);
		const diagnostics = {
			errorName: 'LedgerUnavailableError',
			codes: ['ERR_POSTGRES_CONNECTION_REFUSED'],
		};

		expect(
			lines.map((line) => {
				const {
					level,
					message,
					jobName,
					jobId,
					attempt,
					nextDelayMs,
					errorName,
					codes,
					failedJobId,
				} = JSON.parse(line);

				return {
					level,
					message,
					jobName,
					jobId,
					attempt,
					nextDelayMs,
					errorName,
					codes,
					failedJobId,
				};
			}),
		).toEqual([
			{
				level: 'info',
				message: 'Queue job attempt failed',
				jobName: name,
				jobId,
				attempt: 1,
				nextDelayMs: inline ? 0 : 750,
				failedJobId: undefined,
				...diagnostics,
			},
			{
				level: 'info',
				message: 'Queue job attempt failed',
				jobName: name,
				jobId,
				attempt: 2,
				nextDelayMs: inline ? 0 : 1750,
				failedJobId: undefined,
				...diagnostics,
			},
			{
				level: 'error',
				message: 'Queue job failed',
				jobName: name,
				jobId,
				attempt: 3,
				nextDelayMs: null,
				failedJobId: 1,
				...diagnostics,
			},
		]);
		expect(lines.join('\n')).not.toContain('confidential');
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
			{ name, jobId: 'attempt-1', attempts: 0, payload: {} },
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

	const lines: string[] = [];

	const logger = new Logger('queue', {
		sink: {
			write: (line) => {
				lines.push(line);
			},
		},
	});

	await runWithLogger(logger, () =>
		runQueueJob({ name, jobId: 'attempt-1', attempts: 0, payload: {} }, failedJobs, jobRegistry),
	);
	const successes = lines
		.map((line) => JSON.parse(line))
		.filter((line) => line.message === 'Queue job completed');

	expect(successes).toEqual([
		expect.objectContaining({ attempt: 3, jobId: 'attempt-1', durationMs: expect.any(Number) }),
	]);
	expect(seen.map((context) => context.attempt)).toEqual([1, 2, 3]);
	expect(new Set(seen.map((context) => context.jobId)).size).toBe(1);
	expect(new Set(seen.map((context) => context.signal)).size).toBe(1);
	expect(failures).toEqual([]);
});

test('stored failure reasons never expose arbitrary messages or private stack frames', () => {
	expect(failedJobReason('Streams job cancelled')).toEqual('Streams job cancelled');
	expect(failedJobReason('Job handler failed\nError: private')).toEqual('Job handler failed');
	expect(failedJobReason('Job handler failed with private details')).toEqual(
		'See worker diagnostics',
	);
});

test('a completed handler followed by failed finalization records the execution stage', async () => {
	const registry = new JobRegistry();

	const order: string[] = [];

	const failure = new Error('transaction finalization failed');

	registry.register(
		'finalize',
		() =>
			new (class extends Job {
				override readonly maxAttempts = 1;
				async handle() {
					order.push('handled');
				}
			})(),
	);
	const services: Pick<QueueServices, 'runAttempt' | 'recordFailure'> = {
		async runAttempt(_job, context, work) {
			await work(context);
			order.push('finalize');
			throw failure;
		},
		async recordFailure(input) {
			order.push(failedJobReason(input.exception));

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

	await expect(
		runQueueJob(
			{ name: 'finalize', payload: {}, jobId: 'queue:finalize', attempts: 0 },
			services,
			registry,
		),
	).rejects.toBe(failure);
	expect(order).toEqual(['handled', 'finalize', 'Execution finalization failed']);
});
