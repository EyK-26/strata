import { expect, test } from 'bun:test';

import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { RedisClient } from 'bun';

import { Logger, runWithLogger } from '#core/logging/logger';
import { Job, type JobContext } from '#core/queue/index';
import {
	parseQueueJobEnvelope,
	serializeQueueJobEnvelope,
	snapshotQueueJobEnvelope,
} from '#core/queue/jobEnvelope';
import { JobRegistry } from '#core/queue/jobRegistry';
import { createQueueHandoff } from '#core/queue/queueHandoff';
import { createSystemQueueServices } from '#core/queue/queueServices';
import { streamQueueKey } from '#core/queue/redisQueueKeys';
import { RedisStreamsQueue } from '#core/queue/redisStreams';
import { streamDeadLetterKey, streamRetryKey } from '#core/queue/redisStreamsProtocol';
import { RedisStreamsWorker } from '#core/queue/redisStreamsWorker';
import {
	currentTraceId,
	currentTraceparent,
	runWithTraceContext,
	runWithTraceparent,
	validTraceparent,
} from '#core/tracing/traceContext';
import {
	createCorrelationMiddleware,
	createTracingMiddleware,
	createTracingRuntime,
} from '#core/tracing/tracingMiddleware';

import { createIdentityQueue } from '../helpers/identityQueue';
import { redisTest } from '../helpers/infrastructure';
import { withOutboxes } from '../helpers/outboxApplication';
import { withQueuePersistence } from '../helpers/queuePersistence';

const origin = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 };

const unrelated = { traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), traceFlags: 0 };

const sampled = `00-${origin.traceId}-${origin.spanId}-01`;

test('durable metadata validates identities and restores the caller scope', async () => {
	expect(currentTraceparent()).toBeUndefined();
	for (const value of [
		undefined,
		null,
		1,
		'',
		'secret-value',
		sampled.toUpperCase(),
		sampled.replace(/^00/, 'ff'),
		`00-${'0'.repeat(32)}-${origin.spanId}-01`,
		`00-${origin.traceId}-${'0'.repeat(16)}-01`,
		`${sampled}-extra`,
	]) {
		expect(validTraceparent(value)).toBe(false);
		const envelope = { name: 'job', jobId: 'job-1', attempts: 0, payload: {}, traceparent: value };

		expect(parseQueueJobEnvelope(JSON.stringify(envelope))?.traceparent).toBeUndefined();
		expect(snapshotQueueJobEnvelope(envelope as never).traceparent).toBeUndefined();
	}

	await runWithTraceContext(origin, async () => {
		expect(currentTraceparent()).toBe(sampled);
		expect(() =>
			runWithTraceparent(undefined, () => {
				expect(currentTraceId()).toBeNull();
				throw new Error('callback failure');
			}),
		).toThrow('callback failure');
		expect(currentTraceparent()).toBe(sampled);
		await runWithTraceparent(sampled.replace(/01$/, '00'), async () => {
			await Promise.resolve();
			expect(currentTraceparent()).toBe(sampled.replace(/01$/, '00'));
		});
		expect(currentTraceparent()).toBe(sampled);
	});
	expect(currentTraceId()).toBeNull();
	expect(runWithTraceContext({ ...origin, traceFlags: 256 }, currentTraceparent)).toBeUndefined();
	expect(runWithTraceContext({ ...origin, traceFlags: undefined }, currentTraceparent)).toBe(
		sampled.replace(/01$/, '00'),
	);
	expect(
		parseQueueJobEnvelope(
			serializeQueueJobEnvelope({
				jobId: crypto.randomUUID(),
				attempts: 0,
				name: 'job',
				payload: {},
				traceparent: sampled,
			}),
		)?.traceparent,
	).toBe(sampled);
});

redisTest('Streams preserves sampling, signed admission and retries', async () => {
	await withQueuePersistence(async (persistence) => {
		const url = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

		const prefix = `durable-trace-${crypto.randomUUID()}`;

		const keys: [string, string, string] = [`${prefix}:h`, `${prefix}:d`, `${prefix}:l`];

		const client = new RedisClient(url);

		const registry = new JobRegistry();

		const seen: Array<{ marker: string; parent: string | undefined }> = [];

		let retry = 0;

		const job = new (class extends Job<{ marker: string }> {
			override readonly maxAttempts = 2;
			override readonly backoffMs = 0;

			async handle(payload: { marker: string }, context?: JobContext) {
				expect(context?.actor).toEqual({ kind: 'principal', claims: { id: 7 } });
				seen.push({ marker: payload.marker, parent: currentTraceparent() });

				if (payload.marker === 'retry' && retry++ === 0) {
					throw new Error('Retry fixture');
				}
			}
		})();

		registry.register('trace.job', () => job);
		registry.track('trace.job', job);
		const handoff = createQueueHandoff({
			key: new Uint8Array(32).fill(17),
			audience: 'trace.fixture',
		});

		const producer = new RedisStreamsQueue(url, registry, keys);

		const identityQueue = createIdentityQueue(producer, registry, handoff, {
			actor: { kind: 'principal', claims: { id: 7 } },
		});

		const services = createSystemQueueServices(persistence.invoke, { handoff });

		const worker = new RedisStreamsWorker(
			url,
			services,
			registry,
			0,
			keys,
			{ maxAttempts: 2, backoffMs: 0 },
			200,
		);

		try {
			for (const [marker, sampleRatio] of [
				['not sampled', 0],
				['sampled', 1],
				['no collector', undefined],
			] as const) {
				const runtime =
					sampleRatio === undefined
						? undefined
						: createTracingRuntime({ env: {}, exporter: new InMemorySpanExporter(), sampleRatio });

				try {
					const response = await (
						runtime ? createTracingMiddleware(runtime) : createCorrelationMiddleware()
					)(new Request('http://fixture/jobs'), async () => {
						await identityQueue.dispatch(job, { marker });

						return new Response();
					});

					const parent = response.headers.get('traceparent') ?? undefined;

					expect(validTraceparent(parent)).toBe(true);
					expect(parent?.slice(-2)).toBe(sampleRatio === 0 ? '00' : '01');
					await runWithTraceContext(unrelated, async () => {
						await expect(worker.processNext()).resolves.toBe(true);
						expect(currentTraceId()).toBe(unrelated.traceId);
					});
					expect(seen.at(-1)).toEqual({ marker, parent });
				} finally {
					await runtime?.shutdown();
				}
			}

			await identityQueue.dispatch(job, { marker: 'plain' });
			const plain = (await client.send('XRANGE', [streamQueueKey(keys[1]), '-', '+'])) as Array<
				[string, string[]]
			>;

			expect(JSON.parse(plain[0]?.[1][1] ?? '{}')).not.toHaveProperty('traceparent');
			await runWithTraceContext(unrelated, () => worker.processNext());
			expect(seen.at(-1)).toEqual({ marker: 'plain', parent: undefined });

			await runWithTraceContext(origin, () => identityQueue.dispatch(job, { marker: 'retry' }));
			await expect(worker.processNext()).resolves.toBe(true);
			const retries = await client.send('ZRANGE', [streamRetryKey(keys[1]), '0', '-1']);

			expect(JSON.parse(String(retries[0])).traceparent).toBe(sampled);
			await expect(worker.processNext()).resolves.toBe(true);
			expect(seen.filter((item) => item.marker === 'retry')).toEqual([
				{ marker: 'retry', parent: sampled },
				{ marker: 'retry', parent: sampled },
			]);

			const invalidTracePayload = { marker: 'invalid-trace' };

			await client.send('XADD', [
				streamQueueKey(keys[1]),
				'*',
				'payload',
				serializeQueueJobEnvelope({
					jobId: crypto.randomUUID(),
					attempts: 0,
					name: 'trace.job',
					payload: invalidTracePayload,
					traceparent: 'private-parent-secret',
					handoff: handoff.seal('trace.job', invalidTracePayload, {
						actor: { kind: 'principal', claims: { id: 7 } },
					}),
				}),
			]);
			await runWithTraceContext(unrelated, () => worker.processNext());
			expect(seen.at(-1)).toEqual({ marker: 'invalid-trace', parent: undefined });
			const before = seen.length;

			await client.send('XADD', [
				streamQueueKey(keys[1]),
				'*',
				'payload',
				serializeQueueJobEnvelope({
					jobId: crypto.randomUUID(),
					attempts: 0,
					name: 'trace.job',
					payload: { marker: 'tampered' },
					traceparent: sampled,
					handoff: handoff.seal(
						'trace.job',
						{ marker: 'signed' },
						{
							actor: { kind: 'principal', claims: { id: 7 } },
						},
					),
				}),
			]);
			await expect(worker.processNext()).resolves.toBe(true);
			expect(seen).toHaveLength(before);
			expect(Number(await client.send('XLEN', [streamDeadLetterKey(keys[1])]))).toBe(1);
			expect(await persistence.services.listRecent()).toEqual([]);
		} finally {
			worker.close();
			producer.close();
			for (const key of keys) {
				await client.del(streamQueueKey(key), streamRetryKey(key), streamDeadLetterKey(key));
			}

			client.close();
		}
	});
});

redisTest('the failure lines of a Streams job name the trace that dispatched it', async () => {
	await withQueuePersistence(async ({ services }) => {
		const url = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

		const prefix = `durable-trace-log-${crypto.randomUUID()}`;

		const keys = [`${prefix}:h`, `${prefix}:d`, `${prefix}:l`] as const;

		const client = new RedisClient(url);

		const registry = new JobRegistry();

		const job = new (class extends Job {
			override readonly maxAttempts = 2;
			override readonly backoffMs = 0;

			async handle() {
				throw new Error('handler failure');
			}
		})();

		registry.register('trace.failing', () => job);
		registry.track('trace.failing', job);
		const producer = new RedisStreamsQueue(url, registry, keys);

		const lines: Array<Record<string, unknown>> = [];

		const logger = new Logger('queue', {
			level: 'info',
			sink: { write: (line) => void lines.push(JSON.parse(line)) },
		});

		const unavailable = async () => {
			throw new Error('storage unavailable');
		};

		try {
			for (const [recordFailure, ends] of [
				[services.recordFailure.bind(services), []],
				[unavailable, ['Queue reservation could not settle']],
			] as const) {
				const worker = new RedisStreamsWorker(
					url,
					{ runAttempt: services.runAttempt.bind(services), recordFailure },
					registry,
					0,
					keys,
				);

				try {
					await runWithTraceContext(origin, () => producer.dispatch(job, {}));
					await runWithTraceContext(unrelated, () =>
						runWithLogger(logger, async () => {
							await expect(worker.processNext()).resolves.toBe(true);
							await expect(worker.processNext()).resolves.toBe(true);
						}),
					);
				} finally {
					worker.close();
				}

				expect(lines.splice(0).map(({ message, traceId }) => ({ message, traceId }))).toEqual(
					['Queue job attempt failed', 'Queue job failed', ...ends].map((message) => ({
						message,
						traceId: origin.traceId,
					})),
				);
			}
		} finally {
			producer.close();
			for (const key of keys) {
				await client.del(streamQueueKey(key), streamRetryKey(key));
			}

			client.close();
		}
	});
});

test('outbox preserves optional origin through retries of the worker and an operator', async () => {
	const seen: Array<{ id: string; parent: string | undefined }> = [];

	let attempts = 0;

	await withOutboxes(
		[
			{
				maxAttempts: 2,
				retryDelayMs: 1,
				listeners: [
					{
						name: 'receipt',
						event: 'orders.created',
						async handle(event) {
							seen.push({ id: event.id, parent: currentTraceparent() });

							if (event.id === 'retry' && ++attempts <= 2) {
								throw new Error('private-listener-secret');
							}
						},
					},
				],
			},
		],
		async (fixture) => {
			const outbox = fixture.outboxes[0];

			if (!outbox) {
				throw new Error('Missing fixture outbox');
			}

			const process = () =>
				runWithTraceContext(unrelated, async () => {
					await expect(outbox.processNext()).resolves.toBe(true);
					expect(currentTraceId()).toBe(unrelated.traceId);
				});

			await fixture.publish(outbox, 'plain');
			await process();
			expect(seen.at(-1)).toEqual({ id: 'plain', parent: undefined });
			for (const traceFlags of [0, 1]) {
				const id = `sample-${traceFlags}`;

				await runWithTraceContext({ ...origin, traceFlags }, () => fixture.publish(outbox, id));
				await runWithTraceContext(unrelated, () => fixture.publish(outbox, id));
				await process();
				expect(seen.at(-1)).toEqual({
					id,
					parent: sampled.slice(0, -2) + (traceFlags ? '01' : '00'),
				});
			}

			const response = await createCorrelationMiddleware()(
				new Request('http://fixture/orders'),
				async () => {
					await fixture.publish(outbox, 'request');

					return new Response();
				},
			);

			await process();
			expect(seen.at(-1)).toEqual({
				id: 'request',
				parent: response.headers.get('traceparent') ?? '',
			});

			await fixture.publish(outbox, 'invalid');
			await fixture.db.unsafe(
				"UPDATE strata_outbox_event SET traceparent='private-parent-secret' WHERE id='invalid'",
			);
			await process();
			expect(seen.at(-1)).toEqual({ id: 'invalid', parent: undefined });
			await runWithTraceContext(origin, () => fixture.publish(outbox, 'retry'));
			await process();
			await fixture.db.unsafe(
				"UPDATE strata_outbox_delivery SET available_at=0 WHERE event_id='retry'",
			);
			await process();
			expect(await fixture.inspect(outbox, 'retry', 'receipt')).toMatchObject({ status: 'failed' });
			const diagnostics = await fixture.db.unsafe(
				"SELECT error_message FROM strata_outbox_delivery WHERE event_id='retry'",
			);

			expect(JSON.stringify(diagnostics)).not.toContain('private-listener-secret');
			await outbox.retry('retry', 'receipt');
			await process();
			expect(seen.filter((item) => item.id === 'retry')).toEqual([
				{ id: 'retry', parent: sampled },
				{ id: 'retry', parent: sampled },
				{ id: 'retry', parent: sampled },
			]);
			expect(
				await fixture.db.unsafe("SELECT traceparent FROM strata_outbox_event WHERE id='plain'"),
			).toEqual([{ traceparent: null }]);
			expect(currentTraceId()).toBeNull();
		},
	);
});
