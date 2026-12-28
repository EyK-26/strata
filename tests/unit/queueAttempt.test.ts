import { describe, expect, test } from 'bun:test';

import { Logger, runWithLogger } from '#core/logging/logger';
import { failedJobReason } from '#core/queue/failedJobService';
import { Job, type JobContext } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';
import { recordQueueFailure, runQueueAttempt } from '#core/queue/jobRunner';
import { QueueJobWorkspaceError } from '#core/queue/jobWorkspaceError';
import { QueueHandoffError } from '#core/queue/queueHandoff';
import type { QueueServices } from '#core/queue/queueServices';
import { ResilientQueue } from '#core/queue/resilientQueue';

/** What one queue attempt comes to, whatever the driver that asked for it. */
const NAME = 'reported';

const envelope = { name: NAME, jobId: 'queue:stable-id', attempts: 0, payload: { n: 1 } };

const retryPolicy = { maxAttempts: 3, backoffMs: 1000 };

const open: Pick<QueueServices, 'runAttempt'> = {
	runAttempt: (_envelope, context, work) => work(context),
};

function registryWith(job: Partial<Job> & Pick<Job, 'handle'>): JobRegistry {
	const registry = new JobRegistry();

	registry.register(NAME, () => job as Job);

	return registry;
}

const failing = (error: unknown, options: Partial<Job> = {}) =>
	registryWith({
		...options,
		handle: async () => {
			throw error;
		},
	});

/** Runs `work` and returns the log lines it wrote at `level` and above. */
async function logged(level: 'debug' | 'info', work: () => Promise<unknown>) {
	const lines: Array<Record<string, unknown>> = [];

	const logger = new Logger('queue', {
		level,
		sink: { write: (line) => void lines.push(JSON.parse(line)) },
	});

	await runWithLogger(logger, work);

	return lines.map(({ timestamp: _at, channel: _channel, ...line }) => line);
}

const stored = (input: Parameters<QueueServices['recordFailure']>[0]) => ({
	id: 1,
	job_name: input.jobName,
	job_id: input.jobId,
	payload: input.payload,
	exception: input.exception,
	failed_at: new Date(),
});

describe('queue attempt outcomes', () => {
	test('a handler that returns completes the attempt, and one line says so', async () => {
		let outcome: unknown;

		const lines = await logged('debug', async () => {
			outcome = await runQueueAttempt(
				{ ...envelope, attempts: 2 },
				open,
				registryWith({ handle: async () => {} }),
				{ retryPolicy },
			);
		});

		expect(outcome).toEqual({ kind: 'completed' });
		expect(lines).toEqual([
			{
				level: 'debug',
				message: 'Queue job completed',
				jobName: NAME,
				jobId: envelope.jobId,
				attempt: 3,
				durationMs: expect.any(Number),
			},
		]);
	});

	test('a handler is retried with the same envelope until its attempts are used up', async () => {
		const error = new Error('handler failure');

		const registry = failing(error, { maxAttempts: 2, backoffMs: 40 });

		const signed = { ...envelope, handoff: 'signed', traceparent: undefined };

		const first = await runQueueAttempt(signed, open, registry, { retryPolicy, random: () => 0 });

		const next = { ...envelope, handoff: 'signed', attempts: 1 };

		expect(first).toEqual({ kind: 'retry', envelope: next, delayMs: 30 });
		expect(await runQueueAttempt(next, open, registry, { retryPolicy })).toEqual({
			kind: 'failed',
			failure: { stage: 'handler', error, envelope: next },
		});
	});

	test('a job without its own limits follows the policy of the queue', async () => {
		const registry = failing(new Error('handler failure'));

		const options = { retryPolicy: { maxAttempts: 2, backoffMs: 100 }, random: () => 0.5 };

		expect(await runQueueAttempt(envelope, open, registry, options)).toMatchObject({
			kind: 'retry',
			delayMs: 87,
		});
		expect(
			await runQueueAttempt({ ...envelope, attempts: 1 }, open, registry, options),
		).toMatchObject({ kind: 'failed' });
	});

	test('a job is not started again when its worker never settled its last attempt', async () => {
		const error = new Error('handler failure');

		const seen: unknown[] = [];

		const registry = registryWith({
			maxAttempts: 4,
			handle: async (_payload, context) => {
				seen.push(context?.attempt);
				throw error;
			},
		});

		const started: string[] = [];

		const attempt = (attempts: number, interrupted: boolean) =>
			runQueueAttempt({ ...envelope, attempts }, open, registry, {
				retryPolicy,
				interrupted,
				onStart: () => started.push('attempt'),
			});

		expect(await attempt(2, true)).toMatchObject({ kind: 'retry', envelope: { attempts: 3 } });
		expect(await attempt(3, true)).toEqual({
			kind: 'failed',
			failure: { stage: 'handler', error, envelope: { ...envelope, attempts: 3 } },
		});
		expect(seen).toEqual([3, 4]);

		// Past its limit it is refused, however often it is delivered, and the failure names the last.
		expect(await attempt(6, true)).toEqual({
			kind: 'failed',
			failure: {
				stage: 'interrupted',
				error: expect.objectContaining({ message: expect.stringContaining('attempt 4 of 4') }),
				envelope: { ...envelope, attempts: 3 },
			},
		});
		expect(seen).toEqual([3, 4]);
		expect(started).toHaveLength(3);

		// A limit that a deployment lowered does not make an interruption of a retry.
		expect(await attempt(6, false)).toMatchObject({
			kind: 'failed',
			failure: { stage: 'handler' },
		});
		expect(seen).toEqual([3, 4, 7]);
	});

	test('an execution that fails around its handler is an execution failure', async () => {
		const error = new Error('commit refused');

		const services: typeof open = {
			async runAttempt(_envelope, context, work) {
				await work(context);
				throw error;
			},
		};

		const registry = registryWith({ handle: async () => {}, maxAttempts: 1 });

		expect(await runQueueAttempt(envelope, services, registry, { retryPolicy })).toMatchObject({
			kind: 'failed',
			failure: { stage: 'execution', error },
		});
		// The dispatcher of an inline job must see that its execution did not end well.
		await expect(
			runQueueAttempt(envelope, services, registry, { retryPolicy, inline: true }),
		).rejects.toBe(error);
	});

	test('a job that cannot be constructed is never retried', async () => {
		const error = new Error('constructor failure');

		const registry = new JobRegistry();

		registry.register(NAME, () => {
			throw error;
		});

		expect(await runQueueAttempt(envelope, open, registry, { retryPolicy })).toEqual({
			kind: 'failed',
			failure: { stage: 'factory', error, envelope },
		});

		const empty = new JobRegistry();

		empty.register(NAME, () => undefined as never);

		for (const unknown of [new JobRegistry(), empty]) {
			expect(await runQueueAttempt(envelope, open, unknown, { retryPolicy })).toEqual({
				kind: 'failed',
				failure: {
					stage: 'unregistered',
					error: new Error(`Unknown job "${NAME}".`),
					envelope,
				},
			});
		}
	});

	test('a workspace that cannot be established fails the attempt before the job exists', async () => {
		for (const permanent of [false, true]) {
			const error = new QueueJobWorkspaceError('no workspace', permanent);

			let constructed = 0;

			const registry = new JobRegistry();

			registry.register(NAME, () => {
				constructed++;

				return { handle: async () => {} };
			});

			const outcome = await runQueueAttempt(
				envelope,
				{ runAttempt: () => Promise.reject(error) },
				registry,
				{ retryPolicy, random: () => 0 },
			);

			expect(outcome).toEqual(
				permanent
					? { kind: 'failed', failure: { stage: 'workspace', error, envelope } }
					: { kind: 'retry', envelope: { ...envelope, attempts: 1 }, delayMs: 750 },
			);
			expect(constructed).toBe(0);
		}
	});

	test('a message whose identity is refused has no attempt', async () => {
		const error = new QueueHandoffError();

		expect(
			await runQueueAttempt(
				envelope,
				{ runAttempt: () => Promise.reject(error) },
				new JobRegistry(),
				{ retryPolicy },
			),
		).toEqual({ kind: 'refused', quarantine: 'QUEUE_HANDOFF_INVALID', error });
	});

	test('identity errors that the job itself throws are ordinary failures', async () => {
		for (const error of [new QueueHandoffError(), new QueueJobWorkspaceError('mine', true)]) {
			expect(await runQueueAttempt(envelope, open, failing(error), { retryPolicy })).toMatchObject({
				kind: 'retry',
			});
		}
	});

	test('an execution that cannot start throws: no attempt was made', async () => {
		const error = new Error('application is stopping');

		await expect(
			runQueueAttempt(
				envelope,
				{ runAttempt: () => Promise.reject(error) },
				failing(new Error('unreachable')),
				{ retryPolicy },
			),
		).rejects.toBe(error);
	});

	test('an aborted signal ends the attempt without an outcome', async () => {
		const lost = new Error('lease lost');

		const before = new AbortController();

		before.abort(lost);
		let constructed = 0;

		const registry = new JobRegistry();

		const during = new AbortController();

		registry.register(NAME, () => {
			constructed++;

			return {
				async handle(_payload: object, context?: JobContext) {
					during.abort(lost);
					expect(context?.signal.reason).toBe(lost);
					throw new Error('handler failure');
				},
			};
		});

		await expect(
			runQueueAttempt(envelope, open, registry, { retryPolicy, signal: before.signal }),
		).rejects.toBe(lost);
		expect(constructed).toBe(0);
		expect(
			await logged('debug', () =>
				expect(
					runQueueAttempt(envelope, open, registry, { retryPolicy, signal: during.signal }),
				).rejects.toBe(lost),
			),
		).toEqual([]);
		expect(constructed).toBe(1);
	});

	test('a job with a limit that the queue cannot keep is recorded without running', async () => {
		const unreadable = new Error('unreadable limit');

		const refused: Array<readonly [keyof Job, number | (() => number), string]> = [
			...[Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY].map(
				(limit) =>
					[
						'maxAttempts',
						limit,
						'Job maxAttempts must be an integer between 1 and 9007199254740991.',
					] as const,
			),
			...[Number.NaN, -1, 1.5, 2_147_483_648].map(
				(limit) =>
					[
						'backoffMs',
						limit,
						'Job backoffMs must be an integer between 0 and 2147483647.',
					] as const,
			),
			...[Number.NaN, 0, 1.5, 2_147_483_648].map(
				(limit) =>
					[
						'timeoutMs',
						limit,
						'Job timeoutMs must be an integer between 1 and 2147483647.',
					] as const,
			),
			...(['maxAttempts', 'backoffMs', 'timeoutMs'] as const).map(
				(name) =>
					[
						name,
						() => {
							throw unreadable;
						},
						unreadable.message,
					] as const,
			),
		];

		for (const [name, limit, message] of refused) {
			let handled = 0;

			const job = {
				async handle() {
					handled++;
				},
			};

			Object.defineProperty(
				job,
				name,
				typeof limit === 'function' ? { get: limit } : { value: limit },
			);

			const registry = registryWith(job);

			expect(await runQueueAttempt(envelope, open, registry, { retryPolicy })).toMatchObject({
				kind: 'failed',
				failure: { stage: 'factory', error: { message }, envelope },
			});

			// The dispatch of an inline job returns once the failure is recorded.
			const exceptions: string[] = [];

			const record = async (input: Parameters<QueueServices['recordFailure']>[0]) => {
				exceptions.push(input.exception);

				return stored(input);
			};

			const queue = new ResilientQueue(
				{ ...open, recordFailure: record, recordRetryFailure: (_id, input) => record(input) },
				registry,
			);

			class Dispatched extends Job {
				override async handle() {}
			}

			await queue.dispatch(registry.track(NAME, new Dispatched()), {});
			expect(exceptions).toEqual([expect.stringContaining(message)]);
			expect(handled).toBe(0);
		}
	});

	test('the limits of a job are read once, before its handler runs', async () => {
		const limits = { maxAttempts: 2, backoffMs: 100, timeoutMs: 1000 };

		const reads: string[] = [];

		let handled = false;

		const job = {
			async handle() {
				handled = true;
				throw new Error('handler failure');
			},
		};

		for (const [name, limit] of Object.entries(limits)) {
			Object.defineProperty(job, name, {
				get() {
					if (handled) {
						throw new Error('read after the handler');
					}

					reads.push(name);

					return limit;
				},
			});
		}

		expect(
			await runQueueAttempt(envelope, open, registryWith(job), { retryPolicy, random: () => 0 }),
		).toEqual({ kind: 'retry', envelope: { ...envelope, attempts: 1 }, delayMs: 75 });
		expect(reads.sort()).toEqual(Object.keys(limits).sort());
	});

	test('jitter shortens a delay by at most a quarter and never to nothing', async () => {
		for (const [backoffMs, expected] of [
			[0, 0],
			[1, 1],
			[1000, 750],
			[2_147_483_647, 1_610_612_735],
		] as const) {
			const registry = failing(new Error('failed'), { backoffMs });

			expect(
				await runQueueAttempt(envelope, open, registry, { retryPolicy, random: () => 0 }),
			).toMatchObject({ kind: 'retry', delayMs: expected });
			// Nothing waits between the attempts of an inline job.
			expect(
				await runQueueAttempt(envelope, open, registry, { retryPolicy, inline: true }),
			).toMatchObject({ kind: 'retry', delayMs: 0 });
		}
	});
});

describe('queue failure logs', () => {
	class LedgerUnavailableError extends Error {
		override readonly name = 'LedgerUnavailableError';
	}

	// A transport failure underneath an application error, as a real handler would throw it.
	const error = new LedgerUnavailableError('confidential application error', {
		cause: Object.assign(new Error('password=confidential-secret'), {
			code: 'ERR_POSTGRES_CONNECTION_REFUSED',
		}),
	});

	const secret = { ...envelope, payload: { privateValue: 'confidential payload' } };

	const fields = {
		jobName: NAME,
		jobId: envelope.jobId,
		reason: 'Job handler failed',
		errorName: 'LedgerUnavailableError',
		codes: ['ERR_POSTGRES_CONNECTION_REFUSED'],
	};

	test('a retry names its attempt and the actual delay, and nothing the job holds', async () => {
		// The default LOG_LEVEL is info: retried attempts must be visible at that level.
		const lines = await logged('info', () =>
			runQueueAttempt({ ...secret, attempts: 1 }, open, failing(error), {
				retryPolicy,
				random: () => 0.5,
			}),
		);

		expect(lines).toEqual([
			{
				level: 'info',
				message: 'Queue job attempt failed',
				attempt: 2,
				nextDelayMs: 1750,
				...fields,
			},
		]);
		expect(JSON.stringify(lines)).not.toContain('confidential');
	});

	test('a failed job is stored once and named in one line, stored or not', async () => {
		const failure = {
			stage: 'handler',
			error,
			envelope: { ...secret, attempts: 2, handoff: 'signed' },
		} as const;

		const records: unknown[] = [];

		const line = {
			level: 'error',
			message: 'Queue job failed',
			attempt: 3,
			nextDelayMs: null,
			...fields,
		};

		const lines = await logged('info', () =>
			recordQueueFailure(failure, async (input) => {
				records.push(input);

				return stored(input);
			}),
		);

		expect(records).toEqual([
			{
				jobName: NAME,
				jobId: envelope.jobId,
				handoff: 'signed',
				payload: secret.payload,
				exception: expect.stringMatching(
					/^Job handler failed\nLedgerUnavailableError: confidential application error/,
				),
			},
		]);
		expect(lines).toEqual([{ ...line, failedJobId: 1 }]);

		const refused = new Error('storage refused');

		expect(
			await logged('info', () =>
				expect(recordQueueFailure(failure, () => Promise.reject(refused))).rejects.toBe(refused),
			),
		).toEqual([line]);
		expect(JSON.stringify(lines)).not.toContain('confidential');
	});
});

test('the attempts of an inline job share its id and count from one', async () => {
	const seen: JobContext[] = [];

	class Retry extends Job {
		override readonly maxAttempts = 3;

		override async handle(_payload: object, context?: JobContext) {
			if (context && seen.push(context) < 3) {
				throw new Error('transient');
			}
		}
	}

	const registry = new JobRegistry();

	registry.register(NAME, () => new Retry());

	const unexpected = async () => {
		throw new Error('The job succeeded.');
	};

	const queue = new ResilientQueue(
		{ ...open, recordFailure: unexpected, recordRetryFailure: unexpected },
		registry,
	);

	await queue.dispatch(registry.track(NAME, new Retry()), {});
	expect(seen.map((context) => context.attempt)).toEqual([1, 2, 3]);
	expect(new Set(seen.map((context) => context.jobId)).size).toBe(1);
});

test('stored failure reasons never expose arbitrary messages or private stack frames', () => {
	expect(failedJobReason('Job handler failed\nError: private')).toEqual('Job handler failed');
	expect(failedJobReason('Job handler failed with private details')).toEqual(
		'See worker diagnostics',
	);
});
