import { describe, expect, jest, spyOn, test } from 'bun:test';

import { RedisClient } from 'bun';

import RedisCacheStore from '#core/cache/redisCacheStore';
import type { DurableListener } from '#core/events/outbox/index';
import { Job, type JobContext } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';
import { streamQueueKey } from '#core/queue/redisQueueKeys';
import { RedisStreamsQueue } from '#core/queue/redisStreams';
import { streamDeadLetterKey } from '#core/queue/redisStreamsProtocol';
import { RedisStreamsWorker } from '#core/queue/redisStreamsWorker';
import { runDueScheduledTasks, Schedule } from '#core/scheduler/schedule';

import { resolveQueueRuntimeConfig } from '../../src/core/queue/queueConfig';
import { streamRetryKey } from '../../src/core/queue/redisStreamsProtocol';
import { UPDATE_STREAM } from '../../src/core/queue/redisStreamsScripts';
import { withOutboxes } from '../helpers/outboxApplication';
import { createQueuePersistenceFixture } from '../helpers/queuePersistence';
import { isScriptCommand, namesScript } from '../helpers/redisScripts';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { stubRuns } from '../helpers/scheduledRuns';
import { startScriptedRedis } from '../helpers/scriptedRedisServer';

/**
 * The lease heartbeat contract every leased worker keeps (CLAUDE.md rule 9): a renewal that
 * reports the lease taken, fails, or does not confirm the lease before it runs out aborts the
 * work and its outcome is never recorded as done; a healthy lease keeps the work running, and
 * no renewal starts once the work has finished.
 */

type Plan = 'healthy' | 'lost' | 'failed' | 'stalled' | { delayReply(leaseMs: number): void };

interface Outcome {
	readonly aborted: boolean;
	readonly completed: boolean;
	readonly renewalsAfterFinish: number;
}

/** The renewals one run sees, decided by the plan; the work is told when to finish. */
function renewals(plan: Plan, leaseMs: number, intervalMs = Math.floor(leaseMs / 3)) {
	let count = 0;

	let afterFinish = 0;

	let finished = false;

	let aborted = false;

	const abortSeen = Promise.withResolvers<void>();

	const enoughRenewals = Promise.withResolvers<void>();

	const lateReply = Promise.withResolvers<void>();

	let lateSignal: AbortSignal | undefined;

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

			if (typeof plan === 'object') {
				plan.delayReply(leaseMs);
				lateReply.resolve();
			}

			return true;
		},
		/**
		 * The leased work: a healthy lease outlives three renewals, any other ends in an abort.
		 * Work a holder starts again after the abort (a cache claiming anew) ends at once.
		 */
		async work(signal: AbortSignal): Promise<void> {
			if (typeof plan === 'object') {
				if (!lateSignal) {
					lateSignal = signal;
					jest.advanceTimersByTime(intervalMs);
					await lateReply.promise;
				}

				return;
			}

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
		async finish(
			advance?: (ms: number) => void,
		): Promise<Pick<Outcome, 'aborted' | 'renewalsAfterFinish'>> {
			finished = true;
			abortSeen.resolve();

			if (typeof plan === 'string') {
				advance?.(intervalMs * 5);
				await Bun.sleep(intervalMs * 5);
			}

			return { aborted: lateSignal?.aborted ?? aborted, renewalsAfterFinish: afterFinish };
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
		const leaseMs = 150;

		const control = renewals(plan, leaseMs);

		const schedule = new Schedule().command('* * * * *', 'contract', ({ signal }) =>
			control.work(signal),
		);

		const runs = stubRuns({ renew: () => control.renew() });

		// The run counts a task only when it could record it as done.
		const completed = await runDueScheduledTasks(schedule, new Date(), { runs, leaseMs }).then(
			(count) => count === 1,
			() => false,
		);

		return { ...(await control.finish()), completed };
	},
};

const cacheReply = (value: object) => {
	const json = JSON.stringify(value);

	return `$${Buffer.byteLength(json)}\r\n${json}\r\n`;
};

const cache: HeartbeatUser = {
	name: 'Redis cache fill',
	async run(plan) {
		const leaseMs = 60;

		const control = renewals(plan, leaseMs);

		// A healthy peer replies on time by definition. Drive both clocks from the
		// scripted exchange so a descheduled test process cannot turn it into a stalled peer.
		const interval = Math.floor(leaseMs / 3);

		let elapsed = 0;

		const advance = (ms: number) => {
			elapsed += ms;
			jest.advanceTimersByTime(ms);
		};

		let replies = 0;

		let completed = false;

		// The first fill is the leased work; a call whose fill lost its lease claims again.
		let firstOwner: string | undefined;

		const server = startScriptedRedis((command, respond) => {
			if (command[0] === 'HMGET') {
				return '*2\r\n$-1\r\n$-1\r\n';
			}

			// The script's own argument follows its keys.
			const request = JSON.parse(command[3 + Number(command[2])] ?? '{}') as {
				op?: string;
				owner?: string;
			};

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
				(owned) => {
					respond(cacheReply({ owned }));

					replies++;

					if (plan === 'healthy' && replies < 3) {
						// The next tick may become due in flight. The heartbeat must
						// serialize it behind the response just sent over the socket.
						advance(interval);
					}
				},
				() => respond('-ERR synthetic renewal failure\r\n'),
			);

			return undefined;
		});

		const store = new RedisCacheStore(server.url, 10_000, {
			commandTimeoutMs: 20_000,
			leaseMs,
			fillTimeoutMs: 20_000,
			waitTimeoutMs: 1000,
			generationRetentionMs: 60_000,
		});

		const healthy = plan === 'healthy';

		if (healthy) {
			jest.useFakeTimers();
		}

		const clock = healthy ? spyOn(performance, 'now').mockImplementation(() => elapsed) : undefined;

		try {
			const result = store.getOrSetTagged(
				'item',
				async (signal) => {
					if (healthy) {
						advance(interval);
					}

					await control.work(defined(signal));

					return 'value';
				},
				[],
			);

			if (healthy) {
				expect(await result).toBe('value');
				expect(replies).toBe(3);
			} else {
				await result.catch(() => undefined);
			}

			const outcome = await control.finish(
				healthy
					? (ms) => {
							// Advance past five ticks and still give any stray socket writes
							// the full observation window on the real event loop.
							advance(ms);
							jest.useRealTimers();
						}
					: undefined,
			);

			return { ...outcome, completed };
		} finally {
			clock?.mockRestore();

			if (healthy) {
				jest.useRealTimers();
			}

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
	...(process.env.MIGRATION_DATABASE_URL ? {} : { skip: 'needs PostgreSQL' }),
	async run(plan) {
		// In the controlled case only local time expires. PostgreSQL must accept the renewal.
		const leaseMs = typeof plan === 'object' ? 60_000 : 90;

		const control = renewals(plan, leaseMs);

		const intervalMs = Math.floor(leaseMs / 3);

		let elapsed = 0;

		const advance = () => {
			elapsed += intervalMs;
			jest.advanceTimersByTime(intervalMs);
		};

		const listener: DurableListener = {
			name: 'receipt',
			event: 'orders.created',
			handle: (_event, { signal }) => {
				if (plan === 'healthy') {
					advance();
				}

				return control.work(signal);
			},
		};

		return await withOutboxes(
			[{ leaseMs, maxAttempts: 1, listeners: [listener] }],
			async (fixture) => {
				const [delivering] = fixture.outboxes;

				if (!delivering) {
					throw new Error('Missing outbox.');
				}

				await fixture.publish(delivering);

				// A healthy store answers before each deadline. Step both clocks on
				// successful SQL replies so host scheduling cannot turn it into expiry.
				if (plan === 'healthy') {
					const [published] = await fixture.db.unsafe<{ available_at: number | string }>(
						'SELECT available_at FROM strata_outbox_delivery',
					);

					const start = Number(defined(published).available_at);

					let confirmed = 0;

					jest.useFakeTimers();
					const clock = spyOn(performance, 'now').mockImplementation(() => elapsed);

					try {
						fixture.faults.beforeInvoke = async (envelope) => {
							if (envelope.actor?.kind === 'system' && envelope.actor.policy === 'outbox.renew') {
								await control.renew();
							}
						};
						fixture.faults.afterExecute = (policy, { text }, rows) => {
							if (text.includes('AS now_ms')) {
								return rows.map((row) => Object.assign({}, row, { now_ms: start + elapsed }));
							}

							if (policy === 'outbox.renew' && text.includes('RETURNING lease_until')) {
								expect(rows).toHaveLength(1);
								confirmed++;

								if (confirmed < 3) {
									advance();
								}
							}

							return rows;
						};
						await delivering.processNext();
						expect(confirmed).toBe(3);
						const finished = control.finish();

						jest.advanceTimersByTime(intervalMs * 5);
						const outcome = await finished;

						const [delivery] = await fixture.delivery();

						expect(confirmed).toBe(3);

						return { ...outcome, completed: delivery?.status === 'completed' };
					} finally {
						clock.mockRestore();
						jest.useRealTimers();
					}
				}

				if (typeof plan === 'object') {
					fixture.faults.afterExecute = async (policy, { text }, rows) => {
						if (policy === 'outbox.renew' && text.includes('RETURNING lease_until')) {
							expect(rows).toHaveLength(1);
							await control.renew();
						}

						return rows;
					};
				} else {
					fixture.faults.beforeInvoke = async (envelope) => {
						if (envelope.actor?.kind !== 'system' || envelope.actor.policy !== 'outbox.renew') {
							return;
						}

						if (!(await control.renew())) {
							// Another owner takes the delivery: the renewal itself then reports the loss.
							await fixture.db.unsafe(
								"UPDATE strata_outbox_delivery SET lease_token='other-owner'",
							);
						}
					};
				}

				await delivering.processNext();
				const outcome = await control.finish();

				const [delivery] = await fixture.delivery();

				return {
					...outcome,
					// The listener's scope can close before the owning heartbeat drains.
					aborted:
						typeof plan === 'object' ? delivery?.error_code === 'lease_expired' : outcome.aborted,
					completed: delivery?.status === 'completed',
				};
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
		const leaseMs = 150;

		const control = renewals(plan, leaseMs);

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
			leaseMs,
		);

		const send = RedisClient.prototype.send;

		const spy = spyOn(RedisClient.prototype, 'send').mockImplementation(function (
			this: RedisClient,
			command: string,
			args: string[],
		) {
			if (
				isScriptCommand(command) &&
				namesScript(args[0], UPDATE_STREAM) &&
				args[8] === 'renew' &&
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
			const outcome = await control.finish();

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

		test('a successful reply after expiry cannot authorize completion', async () => {
			jest.useFakeTimers();
			const time = performance.now.bind(performance);

			let elapsed = 0;

			const clock = spyOn(performance, 'now').mockImplementation(() => time() + elapsed);

			try {
				const outcome = await user.run({
					delayReply(leaseMs) {
						// Only the monotonic clock passes the deadline; the expiry callback cannot run.
						elapsed += leaseMs;
					},
				});

				expect(outcome).toEqual({ aborted: true, completed: false, renewalsAfterFinish: 0 });
			} finally {
				clock.mockRestore();
				jest.useRealTimers();
			}
		});
	});
}
