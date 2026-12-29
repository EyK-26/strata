import { describe, expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { RedisClient } from 'bun';

import { createCacheStore } from '../../src/core/cache/createCacheStore';
import { CacheRepository } from '../../src/core/cache/repository';
import { ServiceContainer } from '../../src/core/contracts/container';
import { createServiceToken } from '../../src/core/contracts/token';
import { InvalidateCacheTagsJob } from '../../src/core/jobs/invalidateCacheTagsJob';
import { Job } from '../../src/core/queue/index';
import { serializeQueueJobEnvelope } from '../../src/core/queue/jobEnvelope';
import { JobRegistry } from '../../src/core/queue/jobRegistry';
import type { QueueRetryPolicy } from '../../src/core/queue/queueConfig';
import type { QueueIdentity } from '../../src/core/queue/queueHandoff';
import { createQueueHandoff, type QueueHandoff } from '../../src/core/queue/queueHandoff';
import {
	createRedisQueueQuarantine,
	QUEUE_QUARANTINE_REASONS,
	type QueueQuarantineReason,
} from '../../src/core/queue/queueQuarantine';
import {
	createSystemQueueServices,
	type QueueInvocation,
} from '../../src/core/queue/queueServices';
import { streamQueueKey } from '../../src/core/queue/redisQueueKeys';
import { RedisStreamsQueue } from '../../src/core/queue/redisStreams';
import {
	ensureStreamGroup,
	STREAM_GROUP,
	streamDeadLetterKey,
} from '../../src/core/queue/redisStreamsProtocol';
import { RedisStreamsWorker } from '../../src/core/queue/redisStreamsWorker';
import { ResilientQueue } from '../../src/core/queue/resilientQueue';
import type { WorkspaceResolver } from '../../src/core/workspace/requestWorkspace';
import { withQueuePersistence } from '../helpers/queuePersistence';
import { reserveStreamJob } from '../helpers/redisStreams';

/**
 * Every way a queued job can fail before its handler runs, and where each one ends up on the
 * Redis Streams worker. A message must end handled, recorded as a failed job, quarantined for review
 * with its reason, or (only while the execution cannot start) redelivered: never silently
 * pending. Quarantine never writes a failed job.
 *
 * Adding an admission failure means adding its scenario here; the last tests fail when a new
 * QueueJobWorkspaceError message or quarantine reason has no scenario.
 */
const redisUrl = process.env.REDIS_URL?.trim() ?? '';

const JOB = 'report';

const PAYLOAD = { n: 1 };

const JOB_ID = 'report-job';

const SYSTEM = { kind: 'system' as const, policy: 'fixture.report' };

const KEY = new Uint8Array(32).fill(41);

type Outcome = 'handled' | 'recorded' | 'quarantined' | 'redelivered';

interface Scenario {
	readonly name: string;
	/** The raw stored message: a stream entry's `payload` field. */
	readonly message: (handoff: QueueHandoff) => string;
	/** Builds a fresh resolver per run. Defaults to one answering every id; `null` configures none. */
	readonly resolveWorkspace?: (() => WorkspaceResolver) | null;
	/** Whether the services verify handoffs. Defaults to true. */
	readonly verifier?: boolean;
	/** Execution starts that fail before the job is constructed (application not ready). */
	readonly startFailures?: number;
	readonly factoryFailure?: boolean;
	/** The factory resolves an application service its container does not bind. */
	readonly missingService?: boolean;
	/** The job says how often it may run with a value that is not a number. */
	readonly unusableLimit?: boolean;
	readonly terminalStorageFailure?: boolean;
	/** Earlier deliveries whose job started and whose worker ended before it settled them. */
	readonly interrupted?: number;
	readonly maxAttempts?: number;
	readonly expected: {
		readonly outcome: Outcome;
		/** For `recorded`: text the failed job's exception contains. */
		readonly failure?: string;
		/** For `quarantined`: the reason stored with the message. */
		readonly reason?: QueueQuarantineReason;
		readonly lookups?: number;
	};
}

const signed =
	(identity: QueueIdentity, payload: object = PAYLOAD) =>
	(handoff: QueueHandoff) =>
		serializeQueueJobEnvelope({
			name: JOB,
			jobId: JOB_ID,
			payload,
			attempts: 0,
			handoff: handoff.seal(JOB, payload, identity),
		});

const workspaceJob = signed({ actor: SYSTEM, workspace: { id: 2 } });

const unsigned = (fields: object) => () =>
	JSON.stringify({ version: 3, jobId: JOB_ID, attempts: 0, ...fields });

/** A signed message with `fields` changed: a form a queue writer never produces. */
const altered =
	(fields: object) =>
	(handoff: QueueHandoff): string =>
		JSON.stringify({ ...JSON.parse(signed({ actor: SYSTEM })(handoff)), ...fields });

/** A signed message with `field` left out: the form a queue writer never produces. */
const without =
	(field: 'version' | 'jobId' | 'attempts' | 'payload') =>
	(handoff: QueueHandoff): string => {
		const { [field]: _omitted, ...stored } = JSON.parse(signed({ actor: SYSTEM })(handoff));

		return JSON.stringify(stored);
	};

const signedFor =
	(name: string, identity: QueueIdentity) =>
	(handoff: QueueHandoff): string =>
		serializeQueueJobEnvelope({
			name,
			jobId: JOB_ID,
			payload: PAYLOAD,
			attempts: 0,
			handoff: handoff.seal(name, PAYLOAD, identity),
		});

const SCENARIOS: readonly Scenario[] = [
	{
		name: 'a blank job id',
		message: altered({ jobId: ' \t ' }),
		expected: { outcome: 'quarantined', reason: 'QUEUE_ENVELOPE_INVALID', lookups: 0 },
	},
	{
		name: 'an envelope without a job id',
		message: without('jobId'),
		expected: { outcome: 'quarantined', reason: 'QUEUE_ENVELOPE_INVALID', lookups: 0 },
	},
	{
		name: 'an envelope without an attempt count',
		message: without('attempts'),
		expected: { outcome: 'quarantined', reason: 'QUEUE_ENVELOPE_INVALID', lookups: 0 },
	},
	{
		name: 'an envelope without a payload',
		message: without('payload'),
		expected: { outcome: 'quarantined', reason: 'QUEUE_ENVELOPE_INVALID', lookups: 0 },
	},
	{
		name: 'a payload nested beyond the snapshot limit',
		message: () =>
			`{"version":3,"name":"report","jobId":"${JOB_ID}","attempts":0,"payload":${'{"nested":'.repeat(12000)}{}${'}'.repeat(12000)}}`,
		expected: { outcome: 'quarantined', reason: 'QUEUE_ENVELOPE_INVALID', lookups: 0 },
	},
	{
		name: 'a throwing factory after successful admission',
		message: signed({ actor: SYSTEM }),
		factoryFailure: true,
		expected: { outcome: 'recorded', failure: 'factory failed', lookups: 0 },
	},
	{
		name: 'a factory whose application service is not bound',
		message: signed({ actor: SYSTEM }),
		missingService: true,
		expected: {
			outcome: 'recorded',
			failure: 'Service "fixture.unbound" is not registered.',
			lookups: 0,
		},
	},
	{
		name: 'a job with a limit that the queue cannot keep',
		message: signed({ actor: SYSTEM }),
		unusableLimit: true,
		expected: { outcome: 'recorded', failure: 'Job maxAttempts must be an integer', lookups: 0 },
	},
	{
		name: 'a signed job without a workspace',
		message: signed({ actor: SYSTEM }),
		expected: { outcome: 'handled', lookups: 0 },
	},
	{
		name: 'a workspace job whose workspace resolves',
		message: workspaceJob,
		expected: { outcome: 'handled', lookups: 1 },
	},
	{
		name: 'malformed JSON',
		message: () => '{not json',
		expected: { outcome: 'quarantined', reason: 'QUEUE_ENVELOPE_INVALID', lookups: 0 },
	},
	{
		name: 'an envelope with an unknown field',
		message: altered({ extra: true }),
		expected: { outcome: 'quarantined', reason: 'QUEUE_ENVELOPE_INVALID', lookups: 0 },
	},
	{
		name: 'an envelope of another version',
		message: altered({ version: 2 }),
		expected: { outcome: 'quarantined', reason: 'QUEUE_ENVELOPE_INVALID', lookups: 0 },
	},
	{
		name: 'an envelope without a version',
		message: without('version'),
		expected: { outcome: 'quarantined', reason: 'QUEUE_ENVELOPE_INVALID', lookups: 0 },
	},
	{
		name: 'a signed job this worker does not know',
		message: signedFor('missing.job', { actor: SYSTEM }),
		expected: { outcome: 'recorded', failure: 'Unknown job "missing.job".', lookups: 0 },
	},
	{
		name: 'a terminal admission failure on the fifth delivery when SQL cannot store it',
		message: signedFor('missing.job', { actor: SYSTEM }),
		terminalStorageFailure: true,
		interrupted: 4,
		expected: { outcome: 'quarantined', reason: 'QUEUE_FAILURE_STORAGE_UNAVAILABLE', lookups: 0 },
	},
	{
		name: 'a signed workspace job this worker does not know',
		message: signedFor('missing.job', { actor: SYSTEM, workspace: { id: 2 } }),
		expected: { outcome: 'recorded', failure: 'Unknown job "missing.job".', lookups: 1 },
	},
	{
		name: 'an unsigned job this worker does not know, where handoffs are required',
		message: unsigned({ name: 'missing.job', payload: PAYLOAD }),
		expected: { outcome: 'quarantined', reason: 'QUEUE_HANDOFF_INVALID', lookups: 0 },
	},
	{
		name: 'an unsigned job where handoffs are required',
		message: unsigned({ name: JOB, payload: PAYLOAD }),
		expected: { outcome: 'quarantined', reason: 'QUEUE_HANDOFF_INVALID', lookups: 0 },
	},
	{
		name: 'a tampered handoff signature',
		message: (handoff) => {
			const stored = JSON.parse(signed({ actor: SYSTEM })(handoff));

			return JSON.stringify({ ...stored, handoff: `${stored.handoff.slice(0, -2)}xx` });
		},
		expected: { outcome: 'quarantined', reason: 'QUEUE_HANDOFF_INVALID', lookups: 0 },
	},
	{
		name: 'a handoff sealed for another payload',
		message: (handoff) =>
			serializeQueueJobEnvelope({
				name: JOB,
				jobId: JOB_ID,
				payload: { n: 2 },
				attempts: 0,
				handoff: handoff.seal(JOB, PAYLOAD, { actor: SYSTEM }),
			}),
		expected: { outcome: 'quarantined', reason: 'QUEUE_HANDOFF_INVALID', lookups: 0 },
	},
	{
		name: 'a handoff sealed with another key',
		message: () =>
			signed({ actor: SYSTEM })(
				createQueueHandoff({ key: new Uint8Array(32).fill(9), audience: 'admission' }),
			),
		expected: { outcome: 'quarantined', reason: 'QUEUE_HANDOFF_INVALID', lookups: 0 },
	},
	{
		name: 'a signed job where no verifier is configured',
		message: signed({ actor: SYSTEM }),
		verifier: false,
		expected: { outcome: 'quarantined', reason: 'QUEUE_HANDOFF_INVALID', lookups: 0 },
	},
	{
		name: 'a workspace job without a workspace resolver',
		message: workspaceJob,
		resolveWorkspace: null,
		expected: {
			outcome: 'recorded',
			failure: 'Queue jobs with a workspace require a workspace resolver.',
			lookups: 0,
		},
	},
	{
		name: 'a workspace that no longer exists',
		message: workspaceJob,
		resolveWorkspace: () => async () => null,
		expected: {
			outcome: 'recorded',
			failure: 'Queue job workspace could not be resolved.',
			lookups: 1,
		},
	},
	{
		name: 'a resolver answering for another workspace',
		message: workspaceJob,
		resolveWorkspace: () => async () => ({ id: 3, slug: 'three' }),
		expected: {
			outcome: 'recorded',
			failure: 'Queue job workspace could not be resolved.',
			lookups: 1,
		},
	},
	{
		name: 'a resolver answer that is not a workspace',
		message: workspaceJob,
		resolveWorkspace: () => async (id) => ({ id, slug: 'two', metadata: ['not', 'a', 'record'] }),
		expected: {
			outcome: 'recorded',
			failure: 'Queue job workspace could not be resolved.',
			lookups: 1,
		},
	},
	{
		name: 'a throwing workspace accessor',
		message: workspaceJob,
		resolveWorkspace: () => async (id) => ({
			id,
			get slug(): string {
				throw new Error('workspace slug accessor failed');
			},
		}),
		expected: { outcome: 'recorded', failure: 'Queue job workspace is unusable:', lookups: 1 },
	},
	{
		name: 'uncloneable workspace metadata',
		message: workspaceJob,
		resolveWorkspace: () => async (id) => ({
			id,
			slug: 'two',
			metadata: { format: () => 'not data' },
		}),
		expected: { outcome: 'recorded', failure: 'Queue job workspace is unusable:', lookups: 1 },
	},
	{
		name: 'a workspace lookup that keeps failing',
		message: workspaceJob,
		resolveWorkspace: () => async () => {
			throw new Error('workspace lookup unavailable');
		},
		maxAttempts: 2,
		expected: {
			outcome: 'recorded',
			failure: 'Queue job workspace lookup failed: workspace lookup unavailable',
			lookups: 2,
		},
	},
	{
		name: 'a workspace lookup that throws a value with no string form',
		message: workspaceJob,
		resolveWorkspace: () => async () => {
			throw Object.create(null);
		},
		expected: {
			outcome: 'recorded',
			failure: 'Queue job workspace lookup failed: Unprintable thrown value (NonError).',
			lookups: 3,
		},
	},
	{
		name: 'a workspace lookup that recovers on retry',
		message: workspaceJob,
		resolveWorkspace: () => {
			let calls = 0;

			return async (id: number) => {
				calls++;

				if (calls === 1) {
					throw new Error('transient workspace lookup failure');
				}

				return { id, slug: 'two' };
			};
		},
		maxAttempts: 2,
		expected: { outcome: 'handled', lookups: 2 },
	},
	{
		name: 'an execution that cannot start yet',
		message: signed({ actor: SYSTEM }),
		startFailures: 1,
		expected: { outcome: 'redelivered', lookups: 0 },
	},
	{
		name: 'an execution that cannot start as often as its job may run',
		message: signed({ actor: SYSTEM }),
		startFailures: 2,
		maxAttempts: 1,
		expected: { outcome: 'redelivered', lookups: 0 },
	},
	{
		name: 'a job whose worker ended during an attempt before its last',
		message: signed({ actor: SYSTEM }),
		interrupted: 1,
		maxAttempts: 2,
		expected: { outcome: 'handled', lookups: 0 },
	},
	{
		name: 'a job whose worker ended during its last attempt',
		message: signed({ actor: SYSTEM }),
		interrupted: 2,
		maxAttempts: 2,
		expected: {
			outcome: 'recorded',
			failure: 'Worker did not record its last attempt\n',
			lookups: 0,
		},
	},
];

const VISIBILITY_MS = 300;

const UNBOUND = createServiceToken<object>('fixture.unbound');

/** A Streams worker with the scenario's services and an empty queue of its own. */
interface ScenarioWorker {
	readonly redis: RedisClient;
	readonly keys: [string, string, string];
	readonly worker: RedisStreamsWorker;
	readonly registry: JobRegistry;
	readonly handoff: QueueHandoff;
	readonly services: ReturnType<typeof createSystemQueueServices>;
	readonly counts: { factories: number; handled: number; lookups: number };
	pending(): Promise<number>;
	/** Makes PostgreSQL refuse every new failed job. */
	refuseFailedJobs(): Promise<void>;
}

async function withScenarioWorker<T>(
	scenario: Omit<Scenario, 'name' | 'message' | 'expected'>,
	work: (fixture: ScenarioWorker) => Promise<T>,
): Promise<T> {
	const prefix = `strata:queue-admission:${crypto.randomUUID()}`;

	const keys: [string, string, string] = [`${prefix}:high`, `${prefix}:default`, `${prefix}:low`];

	const redis = new RedisClient(redisUrl);

	return withQueuePersistence(async ({ invoke, run }) => {
		const handoff = createQueueHandoff({ key: KEY, audience: 'admission' });

		const counts = { factories: 0, handled: 0, lookups: 0 };

		let startFailures = scenario.startFailures ?? 0;

		const resolver =
			scenario.resolveWorkspace === undefined
				? async (id: number) => ({ id, slug: 'two' })
				: scenario.resolveWorkspace?.();

		const counted: QueueInvocation = (envelope, work, options) => {
			if (envelope.kind === 'job' && startFailures > 0) {
				startFailures--;

				return Promise.reject(new Error('APPLICATION_NOT_READY'));
			}

			return invoke(envelope, work, options);
		};

		const services = createSystemQueueServices(counted, {
			...(scenario.verifier === false ? {} : { handoff }),
			...(resolver
				? {
						resolveWorkspace: (id: number) => {
							counts.lookups++;

							return resolver(id);
						},
					}
				: {}),
		});

		const registry = new JobRegistry();

		registry.attachServices(new ServiceContainer());

		class Report extends Job<typeof PAYLOAD> {
			override readonly maxAttempts = scenario.unusableLimit ? Number.NaN : undefined;

			override async handle() {
				counts.handled++;
			}
		}

		registry.register(JOB, (services) => {
			counts.factories++;

			if (scenario.factoryFailure) {
				throw new Error('factory failed');
			}

			if (scenario.missingService) {
				services.resolve(UNBOUND);
			}

			return new Report();
		});

		const worker = new RedisStreamsWorker(
			redisUrl,
			services,
			registry,
			0,
			keys,
			{ maxAttempts: scenario.maxAttempts ?? 3, backoffMs: 0 },
			VISIBILITY_MS,
		);

		try {
			return await work({
				redis,
				keys,
				worker,
				registry,
				handoff,
				services,
				counts,
				pending: async () =>
					Number((await redis.send('XPENDING', [streamQueueKey(keys[1]), STREAM_GROUP]))[0]),
				refuseFailedJobs: async () => {
					await run((database) =>
						database.execute({
							text: 'ALTER TABLE failed_job ADD CONSTRAINT fixture_deny_record CHECK (false) NOT VALID',
							params: [],
						}),
					);
				},
			});
		} finally {
			worker.close();
			await redis.send('DEL', [
				...keys,
				...keys.map(streamQueueKey),
				...keys.map(streamDeadLetterKey),
			]);
			redis.close();
		}
	});
}

/** The reasons of every quarantined message. */
async function quarantineReasons(keys: [string, string, string]) {
	const quarantine = createRedisQueueQuarantine({ redisUrl, keys });

	try {
		return (await quarantine.list()).map((message) => message.reason);
	} finally {
		quarantine.close();
	}
}

function admit(scenario: Scenario) {
	return withScenarioWorker(scenario, async (fixture) => {
		const { counts, handoff, keys, pending, redis, services, worker } = fixture;

		const stored = scenario.message(handoff);

		await redis.send('XADD', [streamQueueKey(keys[1]), '*', 'payload', stored]);

		if (scenario.terminalStorageFailure) {
			await fixture.refuseFailedJobs();
		}

		if (scenario.interrupted) {
			await ensureStreamGroup(redis, keys[1]);
			const { reservation } = await reserveStreamJob(redis, keys[1], 'previous-worker');

			if (!reservation) {
				throw new Error('Expected the prior worker to reserve the entry');
			}

			await redis.send('XCLAIM', [
				streamQueueKey(keys[1]),
				STREAM_GROUP,
				reservation.owner,
				'0',
				reservation.id,
				'IDLE',
				String(VISIBILITY_MS),
				'RETRYCOUNT',
				String(scenario.interrupted),
				'JUSTID',
			]);
		}

		// Streams schedule retries as new entries; give every attempt a chance to run.
		for (let pass = 0; pass < (scenario.maxAttempts ?? 3) + 1; pass++) {
			await worker.processNext();
		}

		const pendingBeforeRedelivery = await pending();

		const handledBeforeRedelivery = counts.handled;

		for (let pass = 0; pass < (scenario.startFailures ?? 0); pass++) {
			// The reservation stays in place; the next worker pass reclaims it after its lease.
			await Bun.sleep(VISIBILITY_MS + 200);
			await worker.processNext();
		}

		return {
			...counts,
			handledBeforeRedelivery,
			pending: await pending(),
			pendingBeforeRedelivery,
			reasons: await quarantineReasons(keys),
			failures: (await services.listRecent()).map((record) => record.exception),
		};
	});
}

describe.skipIf(!redisUrl)('queue admission failures', () => {
	for (const scenario of SCENARIOS) {
		const { outcome, failure, lookups, reason } = scenario.expected;

		test(`Streams: ${scenario.name} is ${outcome}`, async () => {
			const result = await admit(scenario);

			expect(result.pending).toBe(0);

			if (lookups !== undefined) {
				expect(result.lookups).toBe(lookups);
			}

			switch (outcome) {
				case 'handled':
					expect(result.handled).toBe(1);
					expect(result.failures).toEqual([]);
					expect(result.reasons).toEqual([]);
					break;
				case 'recorded':
					expect(result.factories).toBe(
						scenario.factoryFailure ||
							scenario.missingService ||
							scenario.unusableLimit ||
							scenario.interrupted
							? 1
							: 0,
					);
					expect(result.handled).toBe(0);
					expect(result.failures).toHaveLength(1);
					expect(result.failures[0]).toContain(failure ?? '');
					expect(result.reasons).toEqual([]);
					break;
				case 'quarantined':
					expect(result.factories).toBe(0);
					expect(result.handled).toBe(0);
					expect(result.failures).toEqual([]);
					expect(result.reasons).toEqual([reason ?? null]);
					break;
				case 'redelivered':
					expect(result.handledBeforeRedelivery).toBe(0);
					expect(result.pendingBeforeRedelivery).toBe(1);
					expect(result.handled).toBe(1);
					expect(result.failures).toEqual([]);
					break;
			}
		});
	}
});

/** Text that JSON carries and PostgreSQL text does not, in what a job was given and in what it threw. */
const UNSTORABLE_TEXT = [
	{ name: 'a NUL', text: 'before\0after' },
	{ name: 'a lone surrogate', text: 'before\ud800after' },
] as const;

/** Runs a job with one attempt on `driver` until its failure is settled. */
const SETTLE = {
	sync: async (
		{ registry, services }: ScenarioWorker,
		job: Job<{ text: string }>,
		text: string,
	) => {
		const queue = new ResilientQueue(services, registry, {
			maxAttempts: 1,
			backoffMs: 0,
		});

		try {
			await queue.dispatch(job, { text });
		} finally {
			await queue.close();
		}
	},
	redis: async ({ keys, pending, registry, worker }: ScenarioWorker, job: Job, text: string) => {
		const queue = new RedisStreamsQueue(redisUrl, registry, keys);

		try {
			await queue.dispatch(job, { text });
		} finally {
			await queue.close();
		}

		await worker.processNext();
		expect(await pending()).toBe(0);
		expect(await quarantineReasons(keys)).toEqual([]);
	},
} as const;

describe.skipIf(!redisUrl)('a failure quoting text that PostgreSQL cannot hold is recorded', () => {
	for (const driver of ['sync', 'redis'] as const) {
		for (const { name, text } of UNSTORABLE_TEXT) {
			test(`${driver}: ${name} in the payload and in the error text`, async () => {
				await withScenarioWorker({ verifier: false, maxAttempts: 1 }, async (fixture) => {
					const { registry, services } = fixture;

					let message = `refused ${text}`;

					class Quoting extends Job<{ text: string }> {
						override async handle() {
							throw new Error(message);
						}
					}

					const job = new Quoting();

					registry.register('quoting', () => job);
					registry.track('quoting', job);
					await SETTLE[driver](fixture, job, text);

					const [record, ...others] = await services.listRecent();

					expect(others).toEqual([]);
					expect(record?.payload).toEqual({ text });
					expect(record?.exception).toStartWith(
						'Job handler failed\nError: refused before\uFFFDafter\n',
					);

					if (!record || driver === 'redis') {
						return;
					}

					// An inline replay that fails again renews the text of the same record.
					message = `refused again ${text}`;
					const queue = new ResilientQueue(services, registry, {
						maxAttempts: 1,
						backoffMs: 0,
					});

					expect(await queue.retryFailedJob(job, record)).toBe(false);
					await queue.close();
					expect(await services.listRecent()).toMatchObject([
						{ id: record.id, exception: expect.stringContaining('again before\uFFFDafter') },
					]);
				});
			});
		}
	}
});

/** One message for each way a delivery can go, and where it ends with and without its storage. */
const DELIVERIES = [
	{ scenario: 'a signed job without a workspace', stored: 'handled', refused: 'handled' },
	{ scenario: 'malformed JSON', stored: 'quarantined', refused: 'quarantined' },
	{ scenario: 'a tampered handoff signature', stored: 'quarantined', refused: 'quarantined' },
	{ scenario: 'a signed job this worker does not know', stored: 'recorded', refused: 'unstored' },
	{ scenario: 'a workspace that no longer exists', stored: 'recorded', refused: 'unstored' },
	{ scenario: 'an execution that cannot start yet', stored: 'pending', refused: 'pending' },
	{ scenario: 'a failing handler', stored: 'recorded', refused: 'unstored' },
] as const;

describe.skipIf(!redisUrl)('a worker goes on after every admission result', () => {
	for (const storage of ['stored', 'refused'] as const) {
		for (const delivery of DELIVERIES) {
			const end = delivery[storage];

			test(`${delivery.scenario}, with failed jobs ${storage}, is ${end}`, async () => {
				const scenario = SCENARIOS.find((candidate) => candidate.name === delivery.scenario);

				await withScenarioWorker(scenario ?? {}, async (fixture) => {
					const { counts, handoff, keys, registry, redis, services, worker } = fixture;

					const stream = streamQueueKey(keys[1]);

					let failures = 0;

					let ordinary = 0;

					registry.register(
						'failing',
						() =>
							new (class extends Job {
								override readonly maxAttempts = 1;
								override async handle() {
									failures++;
									throw new Error('handler failed');
								}
							})(),
					);
					registry.register(
						'ordinary',
						() =>
							new (class extends Job {
								override async handle() {
									ordinary++;
									worker.requestStop();
								}
							})(),
					);

					if (storage === 'refused') {
						await fixture.refuseFailedJobs();
					}

					const message = scenario?.message ?? signedFor('failing', { actor: SYSTEM });

					const entry = String(
						await redis.send('XADD', [stream, '*', 'payload', message(handoff)]),
					);

					await redis.send('XADD', [
						stream,
						'*',
						'payload',
						signedFor('ordinary', { actor: SYSTEM })(handoff),
					]);

					await worker.run();
					expect(ordinary).toBe(1);

					const waits = end === 'pending' || end === 'unstored';

					expect(await fixture.pending()).toBe(waits ? 1 : 0);
					expect(counts.handled).toBe(end === 'handled' ? 1 : 0);
					expect(failures).toBe(delivery.scenario === 'a failing handler' ? 1 : 0);
					expect(await services.listRecent()).toHaveLength(end === 'recorded' ? 1 : 0);
					expect(await quarantineReasons(keys)).toHaveLength(end === 'quarantined' ? 1 : 0);

					if (end !== 'unstored') {
						return;
					}

					// Every later delivery tries to store it again, up to the delivery limit.
					const next = new RedisStreamsWorker(
						redisUrl,
						services,
						registry,
						0,
						keys,
						{ maxAttempts: 1, backoffMs: 0 },
						VISIBILITY_MS,
					);

					try {
						for (let pass = 0; pass < 6 && (await fixture.pending()) > 0; pass++) {
							await redis.send('XCLAIM', [
								stream,
								STREAM_GROUP,
								'expired-owner',
								'0',
								entry,
								'IDLE',
								String(VISIBILITY_MS),
								'JUSTID',
							]);
							await next.processNext();
						}
					} finally {
						next.close();
					}

					expect(await quarantineReasons(keys)).toEqual(['QUEUE_FAILURE_STORAGE_UNAVAILABLE']);
					expect(await services.listRecent()).toEqual([]);
					// Storing is repeated, the job is not: it had the one attempt it may have.
					expect(failures).toBe(delivery.scenario === 'a failing handler' ? 1 : 0);
				});
			});
		}
	}
});

/** Seeds one tagged entry, lets `deliver` run the job without a scope, and reads it back. */
async function flushWithoutScope(
	deliver: (fixture: {
		registry: JobRegistry;
		services: ReturnType<typeof createSystemQueueServices>;
		handoff: QueueHandoff;
		policy: QueueRetryPolicy;
	}) => Promise<void>,
) {
	const cache = new CacheRepository(
		createCacheStore({ driver: 'array', ttlMs: 60_000, maxEntries: 10 }),
	);

	await cache.tags('reports').remember('/reports', async () => 'kept');

	return withQueuePersistence(async ({ invoke }) => {
		const handoff = createQueueHandoff({ key: KEY, audience: 'admission' });

		const services = createSystemQueueServices(invoke, { handoff });

		const registry = new JobRegistry();

		registry.attachServices(new ServiceContainer());
		let attempts = 0;

		registry.register(InvalidateCacheTagsJob.jobName, () => {
			attempts++;

			return new InvalidateCacheTagsJob(cache);
		});

		await deliver({ registry, services, handoff, policy: { maxAttempts: 3, backoffMs: 0 } });

		return {
			attempts,
			cached: await cache.get('/reports'),
			failures: (await services.listRecent()).map((record) => record.exception),
		};
	});
}

describe.skipIf(!redisUrl)('a cache invalidation message without a scope', () => {
	const payload = { tags: ['reports'] };

	const recorded = {
		attempts: 3,
		cached: 'kept',
		failures: [expect.stringContaining('Invalid workspace cache scope.')],
	};

	test('is recorded after its bounded attempts on Streams and flushes nothing', async () => {
		const prefix = `strata:queue-admission:${crypto.randomUUID()}`;

		const keys: [string, string, string] = [`${prefix}:high`, `${prefix}:default`, `${prefix}:low`];

		const redis = new RedisClient(redisUrl);

		let pending: number | undefined;

		const result = await flushWithoutScope(async ({ registry, services, handoff, policy }) => {
			const name = InvalidateCacheTagsJob.jobName;

			const worker = new RedisStreamsWorker(
				redisUrl,
				services,
				registry,
				0,
				keys,
				policy,
				VISIBILITY_MS,
			);

			try {
				await redis.send('XADD', [
					streamQueueKey(keys[1]),
					'*',
					'payload',
					serializeQueueJobEnvelope({
						name,
						jobId: JOB_ID,
						payload,
						attempts: 0,
						handoff: handoff.seal(name, payload, { actor: SYSTEM }),
					}),
				]);

				for (let pass = 0; pass < policy.maxAttempts + 1; pass++) {
					await worker.processNext();
				}

				pending = Number(
					(await redis.send('XPENDING', [streamQueueKey(keys[1]), STREAM_GROUP]))[0],
				);
			} finally {
				worker.close();
				await redis.send('DEL', [
					...keys,
					...keys.map(streamQueueKey),
					...keys.map(streamDeadLetterKey),
				]);
				redis.close();
			}
		});

		expect(result).toEqual(recorded);
		expect(pending).toBe(0);
	});

	test('is recorded after its bounded attempts on the sync driver and flushes nothing', async () => {
		const result = await flushWithoutScope(async ({ registry, services, handoff, policy }) => {
			const queue = new ResilientQueue(services, registry, policy);

			// The type requires a scope; a stored payload is only data.
			await queue.dispatch(new InvalidateCacheTagsJob(), JSON.parse(JSON.stringify(payload)), {
				handoff: handoff.seal(InvalidateCacheTagsJob.jobName, payload, { actor: SYSTEM }),
			});
			await queue.close();
		});

		expect(result).toEqual(recorded);
	});
});

describe('queue admission failure inventory', () => {
	test('every QueueJobWorkspaceError message has a scenario', async () => {
		const directory = join(import.meta.dir, '../../src/core/queue');

		const messages: string[] = [];

		for (const file of await readdir(directory)) {
			const source = await readFile(join(directory, file), 'utf8').catch(() => '');

			for (const match of source.matchAll(/new QueueJobWorkspaceError\(\s*[`'"]([^`'"$]+)/g)) {
				messages.push(match[1] ?? '');
			}
		}

		expect(messages.length).toBeGreaterThan(0);

		const covered = SCENARIOS.flatMap((scenario) => scenario.expected.failure ?? []);

		for (const message of messages) {
			expect(covered.some((failure) => failure.startsWith(message.trim()))).toBe(true);
		}
	});

	test('every quarantine reason has a scenario', () => {
		const covered = new Set(SCENARIOS.flatMap((scenario) => scenario.expected.reason ?? []));

		expect([...covered].sort()).toEqual([...QUEUE_QUARANTINE_REASONS].sort());
	});
});
