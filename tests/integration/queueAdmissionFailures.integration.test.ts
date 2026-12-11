import { describe, expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { RedisClient } from 'bun';

import type { QueueIdentity } from '../../src/core/queue/createAppQueue';
import { Job } from '../../src/core/queue/index';
import { JobRegistry } from '../../src/core/queue/jobRegistry';
import { createQueueHandoff, type QueueHandoff } from '../../src/core/queue/queueHandoff';
import {
	createSystemQueueServices,
	type QueueInvocation,
	type QueueTenantResolver,
} from '../../src/core/queue/queueServices';
import { queueInvalidKey, queueProcessingKey, QueueWorker } from '../../src/core/queue/redisQueue';
import {
	RedisStreamsWorker,
	STREAM_GROUP,
	streamDeadLetterKey,
	streamQueueKey,
} from '../../src/core/queue/redisStreams';
import { withQueuePersistence } from '../helpers/queuePersistence';

/**
 * Every way a queued job can fail before its handler runs, and where each one ends up on both
 * Redis workers. A message must end handled, recorded as a failed job, quarantined for review,
 * or (only while the execution cannot start) redelivered: never silently pending.
 *
 * Adding an admission failure means adding its scenario here; the last test fails when a new
 * QueueJobTenantError message has no scenario.
 */
const redisUrl = process.env.REDIS_URL?.trim() ?? '';

const JOB = 'report';

const PAYLOAD = { n: 1 };

const SYSTEM = { kind: 'system' as const, policy: 'fixture.report' };

const KEY = new Uint8Array(32).fill(41);

type Outcome = 'handled' | 'recorded' | 'quarantined' | 'redelivered';

interface Scenario {
	readonly name: string;
	/** The raw stored message: a list element or a stream entry's `payload` field. */
	readonly message: (handoff: QueueHandoff) => string;
	/** Builds a fresh resolver per run. Defaults to one answering every id; `null` configures none. */
	readonly resolveTenant?: (() => QueueTenantResolver) | null;
	/** Whether the services verify handoffs. Defaults to true. */
	readonly verifier?: boolean;
	/** Execution starts that fail before the job is constructed (application not ready). */
	readonly startFailures?: number;
	readonly maxAttempts?: number;
	readonly expected: {
		readonly outcome: Outcome;
		readonly failure?: string;
		/**
		 * Rejected while parsing the stored message. The Streams worker also records these as
		 * `queue.invalid-envelope` failed jobs; the list worker only quarantines them.
		 */
		readonly unparseable?: boolean;
		readonly lookups?: number;
	};
}

const signed =
	(identity: QueueIdentity, payload: object = PAYLOAD) =>
	(handoff: QueueHandoff) =>
		JSON.stringify({
			name: JOB,
			payload,
			attempts: 0,
			handoff: handoff.seal(JOB, payload, identity),
		});

const tenantJob = signed({ actor: SYSTEM, tenant: { id: 2 } });

const unsigned = (fields: object) => () => JSON.stringify({ attempts: 0, ...fields });

const SCENARIOS: readonly Scenario[] = [
	{
		name: 'a signed job without a tenant',
		message: signed({ actor: SYSTEM }),
		expected: { outcome: 'handled', lookups: 0 },
	},
	{
		name: 'a tenant job whose tenant resolves',
		message: tenantJob,
		expected: { outcome: 'handled', lookups: 1 },
	},
	{
		name: 'malformed JSON',
		message: () => '{not json',
		expected: { outcome: 'quarantined', lookups: 0, unparseable: true },
	},
	{
		name: 'an envelope with an unknown field',
		message: unsigned({ name: JOB, payload: PAYLOAD, extra: true }),
		expected: { outcome: 'quarantined', lookups: 0, unparseable: true },
	},
	{
		name: 'an unknown job name',
		message: unsigned({ name: 'missing.job', payload: PAYLOAD }),
		expected: { outcome: 'quarantined', lookups: 0, unparseable: true },
	},
	{
		name: 'an unsigned job where handoffs are required',
		message: unsigned({ name: JOB, payload: PAYLOAD }),
		expected: { outcome: 'quarantined', lookups: 0 },
	},
	{
		name: 'a tampered handoff signature',
		message: (handoff) => {
			const stored = JSON.parse(signed({ actor: SYSTEM })(handoff));

			return JSON.stringify({ ...stored, handoff: `${stored.handoff.slice(0, -2)}xx` });
		},
		expected: { outcome: 'quarantined', lookups: 0 },
	},
	{
		name: 'a handoff sealed for another payload',
		message: (handoff) =>
			JSON.stringify({
				name: JOB,
				payload: { n: 2 },
				attempts: 0,
				handoff: handoff.seal(JOB, PAYLOAD, { actor: SYSTEM }),
			}),
		expected: { outcome: 'quarantined', lookups: 0 },
	},
	{
		name: 'a handoff sealed with another key',
		message: () =>
			signed({ actor: SYSTEM })(
				createQueueHandoff({ key: new Uint8Array(32).fill(9), audience: 'admission' }),
			),
		expected: { outcome: 'quarantined', lookups: 0 },
	},
	{
		name: 'a signed job where no verifier is configured',
		message: signed({ actor: SYSTEM }),
		verifier: false,
		expected: { outcome: 'quarantined', lookups: 0 },
	},
	{
		name: 'a tenant job without a tenant resolver',
		message: tenantJob,
		resolveTenant: null,
		expected: {
			outcome: 'recorded',
			failure: 'Queue jobs with a tenant require a tenant resolver.',
			lookups: 0,
		},
	},
	{
		name: 'a tenant that no longer exists',
		message: tenantJob,
		resolveTenant: () => async () => null,
		expected: {
			outcome: 'recorded',
			failure: 'Queue job tenant could not be resolved.',
			lookups: 1,
		},
	},
	{
		name: 'a resolver answering for another tenant',
		message: tenantJob,
		resolveTenant: () => async () => ({ id: 3, slug: 'three' }),
		expected: {
			outcome: 'recorded',
			failure: 'Queue job tenant could not be resolved.',
			lookups: 1,
		},
	},
	{
		name: 'a resolver answer that is not a tenant',
		message: tenantJob,
		resolveTenant: () => async (id) => ({ id, slug: 'two', metadata: ['not', 'a', 'record'] }),
		expected: {
			outcome: 'recorded',
			failure: 'Queue job tenant could not be resolved.',
			lookups: 1,
		},
	},
	{
		name: 'a throwing tenant accessor',
		message: tenantJob,
		resolveTenant: () => async (id) => ({
			id,
			get slug(): string {
				throw new Error('tenant slug accessor failed');
			},
		}),
		expected: { outcome: 'recorded', failure: 'Queue job tenant is unusable:', lookups: 1 },
	},
	{
		name: 'uncloneable tenant metadata',
		message: tenantJob,
		resolveTenant: () => async (id) => ({
			id,
			slug: 'two',
			metadata: { format: () => 'not data' },
		}),
		expected: { outcome: 'recorded', failure: 'Queue job tenant is unusable:', lookups: 1 },
	},
	{
		name: 'a tenant lookup that keeps failing',
		message: tenantJob,
		resolveTenant: () => async () => {
			throw new Error('tenant lookup unavailable');
		},
		maxAttempts: 2,
		expected: {
			outcome: 'recorded',
			failure: 'Queue job tenant lookup failed: tenant lookup unavailable',
			lookups: 2,
		},
	},
	{
		name: 'a tenant lookup that recovers on retry',
		message: tenantJob,
		resolveTenant: () => {
			let calls = 0;

			return async (id: number) => {
				calls++;

				if (calls === 1) {
					throw new Error('transient tenant lookup failure');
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
];

type Transport = 'lists' | 'streams';

const VISIBILITY_MS = 300;

async function admit(transport: Transport, scenario: Scenario) {
	const prefix = `strata:queue-admission:${crypto.randomUUID()}`;

	const keys: [string, string, string] = [`${prefix}:high`, `${prefix}:default`, `${prefix}:low`];

	const redis = new RedisClient(redisUrl);

	return withQueuePersistence(async ({ invoke }) => {
		const handoff = createQueueHandoff({ key: KEY, audience: 'admission' });

		let lookups = 0;

		let startFailures = scenario.startFailures ?? 0;

		const resolver =
			scenario.resolveTenant === undefined
				? async (id: number) => ({ id, slug: 'two' })
				: scenario.resolveTenant?.();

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
						resolveTenant: (id: number) => {
							lookups++;

							return resolver(id);
						},
					}
				: {}),
		});

		const registry = new JobRegistry();

		let factories = 0;

		let handled = 0;

		class Report extends Job<typeof PAYLOAD> {
			override async handle() {
				handled++;
			}
		}

		registry.register(JOB, () => {
			factories++;

			return new Report();
		});

		const maxAttempts = scenario.maxAttempts ?? 3;

		const policy = { maxAttempts, backoffMs: 0 };

		const worker =
			transport === 'lists'
				? new QueueWorker(redisUrl, services, registry, 0, keys, policy, VISIBILITY_MS)
				: new RedisStreamsWorker(redisUrl, services, registry, 0, keys, policy, VISIBILITY_MS);

		const pending = async () =>
			transport === 'lists'
				? await redis.llen(queueProcessingKey(keys[1]))
				: Number((await redis.send('XPENDING', [streamQueueKey(keys[1]), STREAM_GROUP]))[0]);

		try {
			const stored = scenario.message(handoff);

			if (transport === 'lists') {
				await redis.send('LPUSH', [keys[1], stored]);
			} else {
				await redis.send('XADD', [streamQueueKey(keys[1]), '*', 'payload', stored]);
			}

			// Streams schedule retries as new entries; give every attempt a chance to run.
			for (let pass = 0; pass < maxAttempts + 1; pass++) {
				await worker.processNext();
			}

			const pendingBeforeRedelivery = await pending();

			const handledBeforeRedelivery = handled;

			if (scenario.startFailures) {
				// The reservation stays in place; the next worker pass reclaims it after its lease.
				await Bun.sleep(VISIBILITY_MS + 200);
				await worker.processNext();
			}

			const quarantined =
				transport === 'lists'
					? await redis.llen(queueInvalidKey(keys[1]))
					: Number(await redis.send('XLEN', [streamDeadLetterKey(keys[1])]));

			return {
				factories,
				handled,
				handledBeforeRedelivery,
				lookups,
				pending: await pending(),
				pendingBeforeRedelivery,
				quarantined,
				failures: (await services.listRecent()).map((record) => record.exception),
			};
		} finally {
			worker.close();
			await redis.send('DEL', [
				...keys,
				...keys.map(queueProcessingKey),
				...keys.map(queueInvalidKey),
				...keys.map(streamQueueKey),
				...keys.map(streamDeadLetterKey),
			]);
			redis.close();
		}
	});
}

describe.skipIf(!redisUrl)('queue admission failures', () => {
	for (const transport of ['lists', 'streams'] as const) {
		for (const scenario of SCENARIOS) {
			const { outcome, failure, lookups, unparseable } = scenario.expected;

			test(`${transport}: ${scenario.name} is ${outcome}`, async () => {
				const result = await admit(transport, scenario);

				expect(result.pending).toBe(0);

				if (lookups !== undefined) {
					expect(result.lookups).toBe(lookups);
				}

				switch (outcome) {
					case 'handled':
						expect(result.handled).toBe(1);
						expect(result.failures).toEqual([]);
						expect(result.quarantined).toBe(0);
						break;
					case 'recorded':
						expect(result.factories).toBe(0);
						expect(result.handled).toBe(0);
						expect(result.failures).toHaveLength(1);
						expect(result.failures[0]).toContain(failure ?? '');
						expect(result.quarantined).toBe(0);
						break;
					case 'quarantined':
						expect(result.factories).toBe(0);
						expect(result.handled).toBe(0);
						expect(result.failures).toEqual(
							unparseable && transport === 'streams' ? ['Malformed or unknown queue envelope'] : [],
						);
						expect(result.quarantined).toBe(1);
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
	}
});

describe('queue admission failure inventory', () => {
	test('every QueueJobTenantError message has a scenario', async () => {
		const directory = join(import.meta.dir, '../../src/core/queue');

		const messages: string[] = [];

		for (const file of await readdir(directory)) {
			const source = await readFile(join(directory, file), 'utf8').catch(() => '');

			for (const match of source.matchAll(/new QueueJobTenantError\(\s*[`'"]([^`'"$]+)/g)) {
				messages.push(match[1] ?? '');
			}
		}

		expect(messages.length).toBeGreaterThan(0);

		const covered = SCENARIOS.flatMap((scenario) => scenario.expected.failure ?? []);

		for (const message of messages) {
			expect(covered.some((failure) => failure.startsWith(message.trim()))).toBe(true);
		}
	});
});
