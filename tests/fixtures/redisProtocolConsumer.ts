/** Public installed APIs and native Bun Redis; no client or timer substitute. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import type { InitializedAppContext } from '@getstrata/bootstrap';
import { createCacheStore } from '@getstrata/core/cache/createCacheStore';
import { CacheRepository } from '@getstrata/core/cache/repository';
import type { Application, TransportDefinition } from '@getstrata/core/contracts/application';
import { Job, type JobContext } from '@getstrata/core/queue';
import type { QueueServices } from '@getstrata/core/queue/createAppQueue';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import { resolveQueueRuntimeConfig } from '@getstrata/core/queue/queueConfig';

const jobRegistry = new JobRegistry();

import {
	createQueueWorkerTransport,
	type QueueWorkerTransport,
} from '@getstrata/core/queue/queueWorkerTransport';
import {
	ensureStreamGroup,
	QUEUE_DEFAULT_KEY,
	queueKeyForPriority,
	RedisStreamsQueue,
	RedisStreamsWorker,
	reserveStreamJob,
	STREAM_GROUP,
	streamQueueKey,
	updateStreamReservation,
} from '@getstrata/core/queue/redisQueue';
import { appKeyPrefix } from '@getstrata/core/runtime/appKeyPrefix';
import { RedisSchedulerLeaseStore } from '@getstrata/core/scheduler/schedule';
import { RedisClient } from 'bun';

const url = process.env.REDIS_URL;
const scope = process.env.APP_KEY_PREFIX;
assert.ok(url, 'Use the explicit dedicated Redis fixture URL.');
assert.ok(scope && /^strata-protocol-[0-9a-f-]{36}$/.test(scope), 'Use a fresh owned namespace.');
const queueRuntime = resolveQueueRuntimeConfig({
	APP_KEY_PREFIX: scope,
});
const application: {
	createApp(options: {
		migrate: false;
		mode: 'command';
		transports: readonly TransportDefinition[];
	}): Promise<{
		context: InitializedAppContext;
		application: Application;
		queueServices: QueueServices;
	}>;
} = await import(new URL('../bootstrap/createApp.ts', import.meta.url).href);
const observer = new RedisClient(url);
const taskId = 'public-protocol';
// Ownership receipt for cleanup only; every lease operation uses the public store.
const taskHash = createHash('sha256')
	.update(JSON.stringify([scope, taskId]))
	.digest('hex');
const ownedPatterns = [`${scope}:*`, `scheduler:{${taskHash}}:*`];
const marker = `qualification-unrelated-${crypto.randomUUID()}`;
let scopeOwned = false;
let markerOwned = false;
let app:
	| { context: InitializedAppContext; application: Application; queueServices: QueueServices }
	| undefined;
let streams: RedisStreamsQueue | undefined;
let secondStreamWorker: QueueWorkerTransport | undefined;
let streamWorker: QueueWorkerTransport | undefined;
let cacheA: CacheRepository | undefined;
let cacheB: CacheRepository | undefined;
let leases: RedisSchedulerLeaseStore | undefined;
async function ownedKeys(): Promise<string[]> {
	const keys = (await Promise.all(ownedPatterns.map((pattern) => observer.keys(pattern)))).flat();
	return [...new Set(keys)].sort();
}
let failure: unknown;
let failed = false;
const cleanupErrors: unknown[] = [];
try {
	assert.deepEqual(
		await ownedKeys(),
		[],
		'Capture an empty namespace before admitting owned work.',
	);
	scopeOwned = true;
	assert.equal(await observer.get(marker), null);
	console.log(
		`OWNED_REDIS_RECEIPT ${JSON.stringify({ scope, patterns: ownedPatterns, marker, emptyNamespace: true })}`,
	);
	markerOwned = true;
	await observer.set(marker, 'preserve');
	const selected = () => {
		if (!app) throw Error('Application queue services not ready');
		return app.queueServices;
	};
	const services: QueueServices = {
		assertStorageReady: () => selected().assertStorageReady(),
		countForMetrics: () => selected().countForMetrics(),
		recordFailure: (input) => selected().recordFailure(input),
		recordRetryFailure: (...args) => selected().recordRetryFailure(...args),
		listRecent: (limit) => selected().listRecent(limit),
		findFailure: (id) => selected().findFailure(id),
		retry: (...args) => selected().retry(...args),
		delete: (id) => selected().delete(id),
		flush: () => selected().flush(),
		admit: (...args) => selected().admit(...args),
		runAttempt: (...args) => selected().runAttempt(...args),
	};
	secondStreamWorker = createQueueWorkerTransport({
		registry: jobRegistry,
		name: 'qualification.second-stream-worker',
		redisUrl: url,
		queueServices: services,
		runtime: queueRuntime,
		createWorker: (redis, services) =>
			new RedisStreamsWorker(
				redis,
				services,
				jobRegistry,
				5,
				queueRuntime.queueKeys,
				undefined,
				queueRuntime.visibilityMs,
			),
	});
	streamWorker = createQueueWorkerTransport({
		registry: jobRegistry,
		name: 'qualification.stream-worker',
		redisUrl: url,
		queueServices: services,
		runtime: queueRuntime,
		createWorker: (redis, services) =>
			new RedisStreamsWorker(
				redis,
				services,
				jobRegistry,
				5,
				queueRuntime.queueKeys,
				undefined,
				queueRuntime.visibilityMs,
			),
	});
	app = await application.createApp({
		migrate: false,
		mode: 'command',
		transports: [secondStreamWorker.transport, streamWorker.transport],
	});
	assert.equal(appKeyPrefix(), scope);
	const effects: string[] = [];
	class ProtocolJob extends Job<{ kind: string }> {
		override async handle(payload: { kind: string }): Promise<void> {
			effects.push(payload.kind);
		}
	}
	const job = new ProtocolJob();
	const jobName = `qualification.protocol.${crypto.randomUUID()}`;
	jobRegistry.register(jobName, () => job);
	jobRegistry.track(jobName, job);
	streams = new RedisStreamsQueue(url, jobRegistry, queueRuntime.queueKeys);
	const queueKey = queueKeyForPriority(job.priority, queueRuntime.queueKeys);
	assert.equal(QUEUE_DEFAULT_KEY, 'strata:queue:default');
	assert.equal(queueKey, `${scope}:queue:default`);
	assert.ok(queueKey.startsWith(`${scope}:`));
	await streams.dispatch(job, { kind: 'first-stream' });
	assert.equal(await secondStreamWorker.processNext(), true);
	assert.deepEqual(effects, ['first-stream']);
	await streams.dispatch(job, { kind: 'reservation' });
	await ensureStreamGroup(observer, queueKey);
	const { reservation } = await reserveStreamJob(
		observer,
		queueKey,
		'owned-consumer',
		'0-0',
		queueRuntime.visibilityMs,
	);
	assert.ok(reservation);
	assert.equal(
		await updateStreamReservation(
			observer,
			queueKey,
			{ ...reservation, owner: 'stale' },
			'ack',
			undefined,
			queueRuntime.visibilityMs,
		),
		false,
	);
	assert.equal(
		await updateStreamReservation(
			observer,
			queueKey,
			reservation,
			'renew',
			undefined,
			queueRuntime.visibilityMs,
		),
		true,
	);
	assert.equal(
		await updateStreamReservation(
			observer,
			queueKey,
			reservation,
			'ack',
			undefined,
			queueRuntime.visibilityMs,
		),
		true,
	);
	assert.equal(
		await updateStreamReservation(
			observer,
			queueKey,
			reservation,
			'ack',
			undefined,
			queueRuntime.visibilityMs,
		),
		false,
	);
	assert.equal(Number(await observer.send('XLEN', [streamQueueKey(queueKey)])), 0);

	const jobId = await streams.enqueue(
		job,
		{ kind: 'streams' },
		{ cancellable: true, timeoutMs: 60_000 },
	);
	assert.ok(jobId.startsWith(`${streamQueueKey(queueKey)}/`));
	assert.equal(await streamWorker.processNext(), true);
	assert.deepEqual(effects, ['first-stream', 'streams']);
	assert.equal(Number(await observer.send('XLEN', [streamQueueKey(queueKey)])), 0);
	assert.equal(await streams.cancel(jobId), false);

	cacheA = new CacheRepository(
		createCacheStore({
			driver: 'redis',
			redisUrl: url,
			ttlMs: 60_000,
			maxEntries: 10,
			namespace: `${scope}:cache:v5:`,
		}),
	);
	cacheB = new CacheRepository(
		createCacheStore({
			driver: 'redis',
			redisUrl: url,
			ttlMs: 60_000,
			maxEntries: 10,
			namespace: `${scope}:cache:v5:`,
		}),
	);
	let fills = 0;
	assert.deepEqual(
		await cacheA.tags('group').remember('filled', async () => ({ value: ++fills })),
		{ value: 1 },
	);
	assert.deepEqual(
		await cacheB.tags('group').remember('filled', async () => ({ value: ++fills })),
		{ value: 1 },
	);
	assert.equal(fills, 1);
	assert.equal(await cacheB.tags('group').flush(), undefined);
	assert.equal(await cacheA.get('filled'), undefined);
	await cacheA.getOrSet('owned?item=one', async () => 1);
	await cacheA.getOrSet('owned?item=two', async () => 2);
	assert.equal(await cacheB.invalidateByPrefix('owned'), undefined);
	assert.equal(await cacheA.size(), 0);

	leases = new RedisSchedulerLeaseStore({ redisUrl: url, namespace: scope });
	const owner = { taskId, occurrenceId: 'one', token: crypto.randomUUID() };
	const stale = { ...owner, token: crypto.randomUUID() };
	assert.equal(await leases.acquire(owner, 60_000), true);
	assert.equal(await leases.acquire(stale, 60_000), false);
	assert.equal(await leases.renew(stale, 60_000), false);
	assert.equal(await leases.complete(stale, 60_000), false);
	await leases.release(stale);
	assert.equal(await leases.renew(owner, 60_000), true);
	assert.equal(await leases.complete(owner, 60_000), true);
	assert.equal(await leases.acquire(owner, 60_000), false);

	const admitted = {
		second: Promise.withResolvers<void>(),
		streams: Promise.withResolvers<void>(),
	};
	const release = Promise.withResolvers<void>();
	const committed = new Set<string>();
	class DrainJob extends Job<{ transport: keyof typeof admitted }> {
		override async handle(
			{ transport }: { transport: keyof typeof admitted },
			context?: JobContext,
		) {
			assert.ok(context?.database);
			admitted[transport].resolve();
			await release.promise;
			await context.database.transaction((database) =>
				database.execute({
					text: 'INSERT INTO queue_drain_effects (transport) VALUES ($1)',
					params: [transport],
				}),
			);
			committed.add(transport);
		}
	}
	const drainJob = new DrainJob();
	const drainName = 'qualification.protocol.drain';
	jobRegistry.register(drainName, () => drainJob);
	jobRegistry.track(drainName, drainJob);
	const polls: Promise<boolean>[] = [];
	const enter = async (
		transport: keyof typeof admitted,
		queue: RedisStreamsQueue,
		worker: QueueWorkerTransport,
	) => {
		await queue.dispatch(drainJob, { transport });
		const poll = worker.processNext();
		polls.push(poll);
		await Promise.race([
			admitted[transport].promise,
			poll.then(() => assert.fail(`${transport} must enter before shutdown`)),
		]);
	};
	try {
		await enter('streams', streams, streamWorker);
		await enter('second', streams, secondStreamWorker);
		const stopping = app.application.stop();
		assert.equal(app.application.state.phase, 'stopping');
		await assert.rejects(
			app.application.run(() => {}),
			/APPLICATION_NOT_READY/,
		);
		release.resolve();
		assert.deepEqual(await Promise.all(polls), [true, true]);
		assert.equal((await stopping).successful, true);
		assert.deepEqual([...committed].sort(), ['second', 'streams']);
		assert.equal(Number(await observer.send('XLEN', [streamQueueKey(queueKey)])), 0);
		const pending = (await observer.send('XPENDING', [streamQueueKey(queueKey), STREAM_GROUP])) as [
			number,
			...unknown[],
		];
		assert.equal(Number(pending[0]), 0);
	} finally {
		release.resolve();
		await Promise.allSettled(polls);
	}
} catch (error) {
	failed = true;
	failure = error;
} finally {
	const cleanups: Array<() => unknown | Promise<unknown>> = [
		() => streams?.close(),
		() => cacheA?.close(),
		() => cacheB?.close(),
		() => leases?.close(),
		async () => {
			const result = await app?.application.stop();
			if (result) assert.ok(result.successful, 'Application cleanup must be confirmed');
		},
		async () => {
			if (!scopeOwned) return;
			const keys = await ownedKeys();
			if (keys.length) await observer.del(...keys);
			assert.deepEqual(await ownedKeys(), [], 'All owned Redis protocol keys must be removed.');
		},
		async () => {
			if (markerOwned) assert.equal(await observer.get(marker), 'preserve');
		},
		async () => {
			if (markerOwned) await observer.del(marker);
		},
		() => observer.close(),
	];
	for (const cleanup of cleanups) {
		try {
			await cleanup();
		} catch (error) {
			cleanupErrors.push(error);
		}
	}
}
if (failed || cleanupErrors.length)
	throw new AggregateError(
		[...(failed ? [failure] : []), ...cleanupErrors],
		'Installed Redis protocol contract or owned cleanup failed.',
	);
console.log(
	'PASS installed native Redis Streams delivery and ACK, cache coordination and scheduler fencing; owned keys restored and unrelated marker preserved',
);
