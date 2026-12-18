import { expect } from 'bun:test';

import { Job } from '@getstrata/core/queue';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import { createQueueHandoff, QueueHandoffError } from '@getstrata/core/queue/queueHandoff';
import {
	createSystemQueueServices,
	type QueueInvocation,
	type QueueServices,
} from '@getstrata/core/queue/queueServices';
import {
	RedisStreamsWorker,
	STREAM_GROUP,
	streamDeadLetterKey,
	streamQueueKey,
} from '@getstrata/core/queue/redisQueue';
import { RedisClient } from 'bun';

import { streamControlKey, streamRetryKey } from '../../src/core/queue/redisStreamsProtocol';
import { redisTest } from '../helpers/infrastructure';
import { createQueuePersistenceFixture } from '../helpers/queuePersistence';

type Failure = Parameters<QueueServices['recordFailure']>[0];

async function fixture(
	work: (fixture: {
		client: RedisClient;
		key: string;
		registry: JobRegistry;
		worker: RedisStreamsWorker;
		failures: Failure[];
		sign(name: string, payload?: object): string;
		push(value: object | string): Promise<void>;
		counts(): { verifications: number; invocations: number };
		failVerification(error?: Error): void;
		failRecording(error?: Error): void;
		delayRecording(ms: number): void;
		age(): Promise<void>;
		assertAcknowledged(): Promise<void>;
		reasons(): Promise<string[]>;
	}) => Promise<void>,
): Promise<void> {
	const url = process.env.REDIS_URL;

	if (!url) {
		throw new Error('Redis admission tests require REDIS_URL.');
	}

	const persistence = await createQueuePersistenceFixture();

	const key = `strata:test:stream-admission:${crypto.randomUUID()}`;

	const client = new RedisClient(url);

	const registry = new JobRegistry();

	const handoff = createQueueHandoff({
		key: new Uint8Array(32).fill(17),
		audience: 'stream-admission-tests',
	});

	const failures: Failure[] = [];

	let verifications = 0;

	let invocations = 0;

	let verificationError: Error | undefined;

	let recordingError: Error | undefined;

	let recordingDelay = 0;

	const invoke: QueueInvocation = (envelope, run, options) => {
		if (envelope.kind === 'job') {
			invocations++;
		}

		return persistence.invoke(envelope, run, options);
	};

	const services = {
		...createSystemQueueServices(invoke, {
			handoff: {
				seal: handoff.seal,
				verify: (envelope) => {
					verifications++;

					if (verificationError) {
						throw verificationError;
					}

					return handoff.verify(envelope);
				},
			},
		}),
		recordFailure: async (failure: Failure) => {
			if (recordingError) {
				throw recordingError;
			}

			if (recordingDelay) {
				await Bun.sleep(recordingDelay);
			}

			failures.push(failure);

			return {
				id: failures.length,
				job_name: failure.jobName,
				job_id: failure.jobId,
				handoff: failure.handoff,
				payload: failure.payload,
				exception: failure.exception,
				failed_at: new Date(),
			};
		},
	};

	const worker = new RedisStreamsWorker(
		url,
		services,
		registry,
		0,
		[key],
		{ maxAttempts: 3, backoffMs: 0 },
		200,
	);

	try {
		await work({
			client,
			key,
			registry,
			worker,
			failures,
			sign: (name, payload = {}) =>
				handoff.seal(name, payload, { actor: { kind: 'system', policy: 'test.job' } }),
			push: async (value) => {
				await client.send('XADD', [
					streamQueueKey(key),
					'*',
					'payload',
					// Stored messages carry a job id and attempt count unless the test overrides them.
					typeof value === 'string'
						? value
						: JSON.stringify({
								jobId: `${streamQueueKey(key)}/${crypto.randomUUID()}`,
								attempts: 0,
								...value,
							}),
				]);
			},
			counts: () => ({ verifications, invocations }),
			failVerification: (error) => {
				verificationError = error;
			},
			failRecording: (error) => {
				recordingError = error;
			},
			delayRecording: (ms) => {
				recordingDelay = ms;
			},
			age: async () => {
				const pending = (await client.send('XPENDING', [
					streamQueueKey(key),
					STREAM_GROUP,
					'-',
					'+',
					'1',
				])) as Array<[string, string, number, number]>;

				const entry = pending[0];

				if (!entry) {
					throw new Error('Expected a pending reservation.');
				}

				await client.send('XCLAIM', [
					streamQueueKey(key),
					STREAM_GROUP,
					entry[1],
					'0',
					entry[0],
					'IDLE',
					'10000',
					'JUSTID',
				]);
			},
			assertAcknowledged: async () => {
				expect(await client.send('XLEN', [streamQueueKey(key)])).toBe(0);
				const pending = (await client.send('XPENDING', [
					streamQueueKey(key),
					STREAM_GROUP,
				])) as unknown[];

				expect(Number(pending[0])).toBe(0);
				expect(await client.send('ZCARD', [streamRetryKey(key)])).toBe(0);
			},
			reasons: async () => {
				const rows = (await client.send('XRANGE', [streamDeadLetterKey(key), '-', '+'])) as Array<
					[string, string[]]
				>;

				return rows.map(([, fields]) => fields[fields.indexOf('reason') + 1] ?? '');
			},
		});
	} finally {
		worker.close();
		try {
			const controls = (await client.send('KEYS', [
				`${streamQueueKey(key)}:control:*`,
			])) as string[];

			await client.del(
				streamQueueKey(key),
				streamDeadLetterKey(key),
				streamRetryKey(key),
				...controls,
			);
		} finally {
			client.close();
			expect((await persistence.close()).successful).toBe(true);
		}
	}
}

for (const state of ['cancelled', 'expired'] as const) {
	for (const identity of ['valid', 'missing', 'invalid'] as const) {
		redisTest(`${state} checks ${identity} identity before controls`, async () => {
			await fixture(async (f) => {
				let constructed = 0;

				f.registry.register('controlled', () => {
					constructed++;

					return {
						handle: async () => {
							throw new Error('Must not execute.');
						},
					};
				});
				const jobId = `${streamQueueKey(f.key)}/${crypto.randomUUID()}`;

				const control = streamControlKey(f.key, jobId);

				if (state === 'cancelled') {
					await f.client.send('HSET', [control, 'state', 'cancelled']);
				}

				await f.push({
					name: 'controlled',
					payload: {},
					jobId,
					...(state === 'cancelled' ? { cancellable: true } : { deadlineAtMs: 1 }),
					...(identity === 'missing'
						? {}
						: { handoff: identity === 'valid' ? f.sign('controlled') : 'invalid.signature' }),
				});
				// Cross the 200 ms visibility window before acknowledging either terminal state.
				f.delayRecording(350);
				expect(await f.worker.processNext()).toBe(true);
				expect(constructed).toBe(0);
				await f.assertAcknowledged();

				if (identity === 'valid') {
					expect(f.failures).toHaveLength(1);
					expect(f.failures[0]?.exception).toBe(
						state === 'cancelled' ? 'Streams job cancelled' : 'Streams job deadline exceeded',
					);
					expect(await f.reasons()).toEqual([]);
					expect(await f.client.send('EXISTS', [control])).toBe(0);
				} else {
					expect(f.failures).toEqual([]);
					expect(await f.reasons()).toEqual(['QUEUE_HANDOFF_INVALID']);

					if (state === 'cancelled') {
						expect(await f.client.send('HGET', [control, 'state'])).toBe('cancelled');
					}
				}

				expect(f.counts()).toEqual({
					verifications: identity === 'missing' ? 0 : 1,
					invocations: 0,
				});
			});
		});
	}
}

redisTest('malformed execution data is quarantined before factories or execution', async () => {
	await fixture(async (f) => {
		let constructed = 0;

		f.registry.register('malformed', () => {
			constructed++;

			return { handle: async () => {} };
		});
		await f.push({
			name: 'malformed',
			payload: {},
			jobId: ' \t ',
			handoff: f.sign('malformed'),
		});
		const deep = `${'{"nested":'.repeat(12000)}{}${'}'.repeat(12000)}`;

		await f.push(`{"name":"malformed","jobId":"malformed-1","attempts":0,"payload":${deep}}`);
		await f.push('{"name":"malformed","jobId":"malformed-2","attempts":0,"payload":{"n":1e400}}');

		for (let index = 0; index < 3; index++) {
			expect(await f.worker.processNext()).toBe(true);
		}

		await f.assertAcknowledged();
		expect(await f.reasons()).toEqual(Array(3).fill('QUEUE_ENVELOPE_INVALID'));
		expect(constructed).toBe(0);
		expect(f.failures).toEqual([]);
		expect(f.counts()).toEqual({ verifications: 0, invocations: 0 });
	});
});

for (const kind of ['factory', 'handler'] as const) {
	redisTest(`${kind} handoff-shaped errors are execution failures, never quarantine`, async () => {
		await fixture(async (f) => {
			let constructed = 0;

			f.registry.register('throws', () => {
				constructed++;

				if (kind === 'factory') {
					throw new QueueHandoffError();
				}

				return new (class extends Job {
					override readonly maxAttempts = 1;
					async handle() {
						throw new QueueHandoffError();
					}
				})();
			});
			await f.push({ name: 'throws', payload: {}, handoff: f.sign('throws') });
			expect(await f.worker.processNext()).toBe(true);
			await f.assertAcknowledged();
			expect(f.failures).toHaveLength(1);
			expect(f.failures[0]?.jobName).toBe('throws');
			expect(await f.reasons()).toEqual([]);
			expect(constructed).toBe(1);
			expect(f.counts()).toEqual({ verifications: 1, invocations: 1 });
			expect(await f.worker.processNext()).toBe(false);
		});
	});
}

redisTest('factory failures retain reservations until recording succeeds', async () => {
	await fixture(async (f) => {
		let constructed = 0;

		f.registry.register('factory', () => {
			constructed++;
			throw new Error('Factory failed.');
		});
		await f.push({ name: 'factory', payload: {}, handoff: f.sign('factory') });
		f.failRecording(new Error('Recorder unavailable.'));
		expect(await f.worker.processNext()).toBe(true);
		expect(await f.client.send('XLEN', [streamQueueKey(f.key)])).toBe(1);
		expect(await f.reasons()).toEqual([]);
		expect(f.failures).toEqual([]);
		f.failRecording();
		await f.age();
		expect(await f.worker.processNext()).toBe(true);
		await f.assertAcknowledged();
		expect(f.failures).toHaveLength(1);
		expect(f.failures[0]?.exception).toContain('Factory failed.');
		expect(constructed).toBe(2);
		expect(await f.reasons()).toEqual([]);
	});
});

redisTest('operational admission errors remain pending and recover', async () => {
	await fixture(async (f) => {
		await f.push({
			name: 'expired',
			payload: {},
			deadlineAtMs: 1,
			handoff: f.sign('expired'),
		});
		f.failVerification(new Error('Verifier temporarily unavailable.'));
		await expect(f.worker.processNext()).rejects.toThrow('Verifier temporarily unavailable.');
		expect(await f.client.send('XLEN', [streamQueueKey(f.key)])).toBe(1);
		expect(await f.reasons()).toEqual([]);
		expect(f.failures).toEqual([]);
		f.failVerification();
		await f.age();
		expect(await f.worker.processNext()).toBe(true);
		await f.assertAcknowledged();
		expect(f.failures[0]?.exception).toBe('Streams job deadline exceeded');
	});
});

redisTest('ordinary admitted work verifies once and executes once', async () => {
	await fixture(async (f) => {
		let handled = 0;

		f.registry.register('ordinary', () => ({
			handle: async () => {
				handled++;
			},
		}));
		await f.push({ name: 'ordinary', payload: {}, handoff: f.sign('ordinary') });
		expect(await f.worker.processNext()).toBe(true);
		await f.assertAcknowledged();
		expect(handled).toBe(1);
		expect(f.failures).toEqual([]);
		expect(await f.reasons()).toEqual([]);
		expect(f.counts()).toEqual({ verifications: 1, invocations: 1 });
	});
});
