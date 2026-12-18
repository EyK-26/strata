import { describe, expect, spyOn, test } from 'bun:test';

import RedisCacheStore from '@getstrata/core/cache/redisCacheStore';
import type { DurableListener } from '@getstrata/core/events/outbox';
import { Job, type JobContext } from '@getstrata/core/queue';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import {
	RedisStreamsQueue,
	RedisStreamsWorker,
	streamDeadLetterKey,
	streamQueueKey,
} from '@getstrata/core/queue/redisQueue';
import {
	runDueScheduledTasks,
	Schedule,
	type SchedulerLeaseStore,
} from '@getstrata/core/scheduler/schedule';
import { RedisClient } from 'bun';

import { resolveQueueRuntimeConfig } from '../../src/core/queue/queueConfig';
import { streamRetryKey } from '../../src/core/queue/redisStreams';
import { withOutboxes } from '../helpers/outboxApplication';
import { createQueuePersistenceFixture } from '../helpers/queuePersistence';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { startScriptedRedis } from '../helpers/scriptedRedisServer';

/**
 * The lease heartbeat contract every leased worker keeps (CLAUDE.md rule 9): a renewal that
 * reports the lease taken, fails, or does not confirm the lease before it runs out aborts the
 * work and its outcome is never recorded as done; a healthy lease keeps the work running, and
 * no renewal starts once the work has finished.
 */

type Plan = 'healthy' | 'lost' | 'failed' | 'stalled';

interface Outcome {
	readonly aborted: boolean;
	readonly completed: boolean;
	readonly renewalsAfterFinish: number;
}

/** The renewals one run sees, decided by the plan; the work is told when to finish. */
function renewals(plan: Plan) {
	let count = 0;

	let afterFinish = 0;

	let finished = false;

	let aborted = false;

	const abortSeen = Promise.withResolvers<void>();

	const enoughRenewals = Promise.withResolvers<void>();

	return {
		/** The outcome of one renewal: held (true), taken (false), or a failure. */
		async renew(): Promise<boolean> {
			count++;

			if (finished) {
				afterFinish++;
			}

			if (count === 3) {
				enoughRenewals.resolve();
			}

			if (plan === 'lost') {
				return false;
			}

			if (plan === 'failed') {
				throw new Error('Synthetic renewal failure.');
			}

			if (plan === 'stalled') {
				// Never confirms before the lease runs out; settles once the work has given up.
				await abortSeen.promise;
			}

			return true;
		},
		/**
		 * The leased work: a healthy lease outlives three renewals, any other ends in an abort.
		 * Work a holder starts again after the abort (a cache claiming anew) ends at once.
		 */
		async work(signal: AbortSignal): Promise<void> {
			if (aborted) {
				return;
			}

			if (plan === 'healthy') {
				await Promise.race([
					enoughRenewals.promise,
					new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true })),
				]);
				aborted = signal.aborted;

				return;
			}

			await new Promise((resolve) => {
				if (signal.aborted) {
					resolve(undefined);
				}

				signal.addEventListener('abort', resolve, { once: true });
			});
			aborted = true;
			abortSeen.resolve();
		},
		/** Waits several renewal intervals after the work finished, counting renewals that started. */
		async finish(intervalMs: number): Promise<Pick<Outcome, 'aborted' | 'renewalsAfterFinish'>> {
			finished = true;
			abortSeen.resolve();
			await Bun.sleep(intervalMs * 5);

			return { aborted, renewalsAfterFinish: afterFinish };
		},
	};
}

interface HeartbeatUser {
	readonly name: string;
	readonly skip?: string;
	run(plan: Plan): Promise<Outcome>;
}

const scheduler: HeartbeatUser = {
	name: 'scheduler',
	async run(plan) {
		const control = renewals(plan);

		let completed = false;

		const store: SchedulerLeaseStore = {
			acquire: async () => true,
			renew: () => control.renew(),
			complete: async () => {
				completed = true;

				return true;
			},
			fail: async () => true,
			release: async () => {},
		};

		const schedule = new Schedule().command('* * * * *', 'contract', ({ signal }) =>
			control.work(signal),
		);

		await runDueScheduledTasks(schedule, new Date(), {
			coordination: 'redis',
			namespace: 'test:lease-heartbeat',
			leaseStore: store,
			leaseMs: 150,
			renewalMs: 10,
		}).catch(() => 0);

		return { ...(await control.finish(10)), completed };
	},
};

const cacheReply = (value: object) => {
	const json = JSON.stringify(value);

	return `$${Buffer.byteLength(json)}\r\n${json}\r\n`;
};

const cache: HeartbeatUser = {
	name: 'Redis cache fill',
	async run(plan) {
		const control = renewals(plan);

		let completed = false;

		// The first fill is the leased work; a call whose fill lost its lease claims again.
		let firstOwner: string | undefined;

		const server = startScriptedRedis((command, respond) => {
			const request = JSON.parse(command.at(-1) ?? '{}') as { op?: string; owner?: string };

			const op = request.op;

			if (op === 'claim') {
				firstOwner ??= request.owner;

				return cacheReply({ kind: 'owner' });
			}

			if (op === 'publish' && request.owner === firstOwner) {
				completed = true;
			}

			if (op !== 'renew') {
				return cacheReply({ owned: true });
			}

			control.renew().then(
				(owned) => respond(cacheReply({ owned })),
				() => respond('-ERR synthetic renewal failure\r\n'),
			);

			return undefined;
		});

		const store = new RedisCacheStore(server.url, 10_000, {
			commandTimeoutMs: 20_000,
			leaseMs: 60,
			fillTimeoutMs: 20_000,
			waitTimeoutMs: 1000,
			generationRetentionMs: 60_000,
		});

		try {
			await store
				.getOrSet('item', async (signal) => {
					await control.work(defined(signal));

					// A fill publishes only a JSON value.
					return 'value';
				})
				.catch(() => undefined);

			return { ...(await control.finish(20)), completed };
		} finally {
			store.close();
			server.stop();
		}
	},
};

function defined<T>(value: T | undefined): T {
	if (value === undefined) {
		throw new Error('Missing contract value.');
	}

	return value;
}

const outbox: HeartbeatUser = {
	name: 'SQL outbox delivery',
	...(process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL
		? {}
		: { skip: 'needs PostgreSQL' }),
	async run(plan) {
		const control = renewals(plan);

		const listener: DurableListener = {
			name: 'receipt',
			event: 'orders.created',
			handle: (_event, { signal }) => control.work(signal),
		};

		return await withOutboxes(
			[{ leaseMs: 90, maxAttempts: 1, listeners: [listener] }],
			async (fixture) => {
				const [delivering] = fixture.outboxes;

				if (!delivering) {
					throw new Error('Missing outbox.');
				}

				await fixture.publish(delivering);
				fixture.faults.beforeInvoke = async (envelope) => {
					if (envelope.actor?.kind !== 'system' || envelope.actor.policy !== 'outbox.renew') {
						return;
					}

					if (!(await control.renew())) {
						// Another owner takes the delivery: the renewal itself then reports the loss.
						await fixture.db.unsafe("UPDATE strata_outbox_delivery SET lease_token='other-owner'");
					}
				};
				await delivering.processNext();
				const outcome = await control.finish(30);

				return { ...outcome, completed: (await fixture.delivery())[0]?.status === 'completed' };
			},
		);
	},
};

class ContractJob extends Job {
	static override readonly jobName = 'lease.heartbeat-contract';
	work: (signal: AbortSignal) => Promise<void> = async () => {};
	async handle(_payload: object, context?: JobContext) {
		await this.work(defined(context?.signal));
	}
}

const worker: HeartbeatUser = {
	name: 'Redis Streams worker',
	...(process.env.REDIS_URL ? {} : { skip: 'needs Redis' }),
	async run(plan) {
		const control = renewals(plan);

		const redisUrl = defined(process.env.REDIS_URL);

		const previousPrefix = process.env.APP_KEY_PREFIX;

		process.env.APP_KEY_PREFIX = `heartbeat-contract-${crypto.randomUUID()}`;
		const keys: [string, string, string] = [...resolveQueueRuntimeConfig(process.env).queueKeys];

		restoreEnvVar('APP_KEY_PREFIX', previousPrefix);
		const job = new ContractJob();

		job.work = (signal) => control.work(signal);
		const registry = new JobRegistry();

		registry.register(ContractJob.jobName, () => job);
		registry.track(ContractJob.jobName, job);
		const inspector = new RedisClient(redisUrl);

		const persistence = await createQueuePersistenceFixture();

		const queue = new RedisStreamsQueue(redisUrl, registry, keys);

		const streams = new RedisStreamsWorker(
			redisUrl,
			persistence.services,
			registry,
			0,
			keys,
			undefined,
			150,
		);

		const send = RedisClient.prototype.send;

		const spy = spyOn(RedisClient.prototype, 'send').mockImplementation(function (
			this: RedisClient,
			command: string,
			args: string[],
		) {
			if (
				command === 'EVAL' &&
				args[9] === 'renew' &&
				keys.some((key) => args[2] === streamQueueKey(key))
			) {
				return control
					.renew()
					.then((held) => (held ? send.call(this, command, args) : 0)) as ReturnType<
					RedisClient['send']
				>;
			}

			return send.call(this, command, args);
		});

		try {
			await queue.dispatch(job, {});
			await streams.processNext();
			const outcome = await control.finish(50);

			let remaining = 0;

			for (const key of keys) {
				remaining += Number(await inspector.send('XLEN', [streamQueueKey(key)]));
			}

			return { ...outcome, completed: remaining === 0 };
		} finally {
			spy.mockRestore();
			streams.close();
			queue.close();

			for (const key of keys) {
				await inspector.del(streamQueueKey(key), streamDeadLetterKey(key), streamRetryKey(key));
			}

			inspector.close();
			await persistence.close();
		}
	},
};

for (const user of [scheduler, cache, outbox, worker]) {
	(user.skip ? describe.skip : describe)(`${user.name} lease heartbeat`, () => {
		test('a healthy lease keeps the work running, and no renewal starts after it finished', async () => {
			expect(await user.run('healthy')).toEqual({
				aborted: false,
				completed: true,
				renewalsAfterFinish: 0,
			});
		});

		for (const plan of ['lost', 'failed', 'stalled'] as const) {
			test(`a ${plan} renewal aborts the work and its outcome is not recorded as done`, async () => {
				const outcome = await user.run(plan);

				expect(outcome.aborted).toBe(true);
				expect(outcome.completed).toBe(false);
				expect(outcome.renewalsAfterFinish).toBe(0);
			});
		}
	});
}
