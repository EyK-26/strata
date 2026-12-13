import { expect, test } from 'bun:test';

import { discoverJobs } from '@getstrata/bootstrap/discoverJobs';
import { createPersistenceInvocation } from '@getstrata/bootstrap/persistenceInvocation';
import {
	createNotificationDelivery,
	createNotificationDispatcher,
	type Notifiable,
	Notification,
	NotificationEnqueueError,
} from '@getstrata/core/notifications';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import { createIdentityQueue, createQueueHandoff } from '@getstrata/core/queue/queueHandoff';
import { createSystemQueueServices } from '@getstrata/core/queue/queueServices';
import {
	RedisStreamsQueue,
	RedisStreamsWorker,
	streamDeadLetterKey,
	streamQueueKey,
	streamRetryKey,
} from '@getstrata/core/queue/redisQueue';
import { ResilientQueue } from '@getstrata/core/queue/resilientQueue';
import { currentTenantId } from '@getstrata/core/tenant/tenantContext';
import { runWithTenantDatabase } from '@getstrata/core/tenant/tenantDatabaseScope';
import { RedisClient } from 'bun';

import { redisTest } from '../helpers/infrastructure';
import { withQueuePersistence } from '../helpers/queuePersistence';

type Data = { userId: number; message: string };

const recipient = (id: number): Notifiable => ({
	getNotificationKey: () => id,
	routeNotificationFor: (channel) => (channel === 'mail' ? 'seven@example.test' : id),
});

class Notice extends Notification {
	constructor(readonly message: string) {
		super();
	}
	override via() {
		return ['mail', 'database', 'mail'];
	}
	override toMail() {
		return { subject: 'Shipped', body: this.message };
	}
	override toDatabase() {
		return { type: 'shipped', title: 'Shipped', body: this.message };
	}
}

class WorkerNotice extends Notice {
	override via(): string[] {
		throw new Error('A channel job must not fan out again');
	}
}

redisTest('channel jobs isolate retries and replay with signed tenant ownership', async () => {
	await withQueuePersistence(async (persistence) => {
		const url = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

		const prefix = `notification-channels-${crypto.randomUUID()}`;

		const keys: [string, string, string] = [`${prefix}:h`, `${prefix}:d`, `${prefix}:l`];

		const client = new RedisClient(url);

		const producers = new JobRegistry();

		const workers = new JobRegistry();

		const foreign = new JobRegistry();

		const name = 'notification.shipped';

		const handoff = createQueueHandoff({
			key: new Uint8Array(32).fill(29),
			audience: 'notifications-app',
		});

		const raw = new RedisStreamsQueue(url, producers, keys);

		const wrongRegistry = new RedisStreamsQueue(url, foreign, keys);

		const identityQueue = createIdentityQueue(raw, producers, handoff, {
			actor: { kind: 'principal', claims: { id: 7 } },
			tenant: { id: 3 },
		});

		const invoke = createPersistenceInvocation(persistence.application, 'test');

		const services = createSystemQueueServices(invoke, {
			handoff,
			resolveTenant: async (id) => (id === 3 ? { id, slug: 'three' } : null),
		});

		const worker = new RedisStreamsWorker(
			url,
			services,
			workers,
			0,
			keys,
			{ maxAttempts: 2, backoffMs: 0 },
			2000,
		);

		const isolatedWorker = new RedisStreamsWorker(
			url,
			createSystemQueueServices(invoke, {
				handoff: createQueueHandoff({
					key: new Uint8Array(32).fill(29),
					audience: 'another-app',
				}),
			}),
			workers,
			0,
			keys,
			{ maxAttempts: 1, backoffMs: 0 },
			2000,
		);

		const producer = createNotificationDispatcher(
			{
				async send() {
					throw new Error('Producer must not send mail');
				},
			},
			undefined,
			{
				database: {
					async send() {
						throw new Error('Producer must not write database notifications');
					},
				},
			},
		);

		const delivery = createNotificationDelivery<Data>({
			name,
			registry: producers,
			resolve() {
				throw new Error('Worker must not use producer-owned services');
			},
		});

		createNotificationDelivery<Data>({
			name,
			registry: foreign,
			resolve() {
				throw new Error('Foreign registry must not deliver');
			},
		});

		let unavailable = true;

		let mailCalls = 0;

		let databaseCalls = 0;

		let resolutions = 0;

		const attempts: Array<{ channel: string; id: string; attempt: number | undefined }> = [];

		const workerDelivery = createNotificationDelivery<Data>({
			name,
			registry: workers,
			retryPolicy: { maxAttempts: 2, backoffMs: 0 },
			resolve(data, context) {
				resolutions++;
				expect(context.actor).toEqual({ kind: 'principal', claims: { id: 7 } });
				expect(context.tenant).toMatchObject({ id: 3, slug: 'three' });
				expect(currentTenantId()).toBe(3);
				expect(data).toEqual({ userId: 7, message: 'private-original-message' });
				const { database, policy, tenant } = context;

				if (!database || !policy || !tenant) {
					throw new Error('Missing owned tenant persistence capabilities');
				}

				const save = (channel: string) =>
					runWithTenantDatabase(database, policy, tenant, async (selected) => {
						const [scope] = await selected.execute<{ tenant: string }>({
							text: "SELECT current_setting('app.tenant_id') AS tenant",
							params: [],
						});

						expect(scope?.tenant).toBe('3');
						await selected.execute({
							text: 'INSERT INTO notification_effects VALUES ($1, $2, $3)',
							params: [channel, data.userId, currentTenantId()],
						});
					});

				return {
					notifiable: recipient(data.userId),
					notification: new WorkerNotice(data.message),
					dispatcher: createNotificationDispatcher(
						{
							async send() {
								mailCalls++;
								attempts.push({ channel: 'mail', id: context.jobId, attempt: context.attempt });
								await save('mail');
							},
						},
						{
							async create(input) {
								databaseCalls++;
								attempts.push({ channel: 'database', id: context.jobId, attempt: context.attempt });

								if (unavailable) {
									throw new Error('Database channel unavailable');
								}

								await save('database');

								return { ...input };
							},
						},
					),
				};
			},
		});

		try {
			await persistence.run((database) =>
				database.execute({
					text: 'CREATE TABLE notification_effects(channel TEXT, user_id INTEGER, tenant_id INTEGER)',
					params: [],
				}),
			);
			expect(await discoverJobs(workers, { manifest: [workerDelivery.job] })).toEqual([name]);
			expect(attempts).toEqual([]);
			const data = { userId: 7, message: 'private-original-message' };

			await producer.queue(recipient(7), new Notice(data.message), {
				queue: identityQueue,
				delivery,
				payload: data,
			});
			data.message = 'mutated-after-enqueue';
			expect(mailCalls + databaseCalls).toBe(0);
			expect(resolutions).toBe(0);
			const entries = (await client.send('XRANGE', [streamQueueKey(keys[1]), '-', '+'])) as Array<
				[string, string[]]
			>;

			expect(entries).toHaveLength(2);
			const envelopes = entries.map((entry) => JSON.parse(entry[1][1] ?? '{}'));

			expect(envelopes.map((entry) => entry.payload.channel)).toEqual(['mail', 'database']);
			for (const envelope of envelopes) {
				expect(handoff.verify(envelope)).toEqual({
					actor: { kind: 'principal', claims: { id: 7 } },
					tenant: { id: 3 },
				});
			}

			await expect(worker.processNext()).resolves.toBe(true);
			await expect(worker.processNext()).resolves.toBe(true);
			expect(mailCalls).toBe(1);
			expect(databaseCalls).toBe(1);
			await expect(worker.processNext()).resolves.toBe(true);
			expect(mailCalls).toBe(1);
			expect(databaseCalls).toBe(2);
			const failures = await services.listRecent();

			expect(failures).toHaveLength(1);
			const failure = failures[0];

			if (!failure) {
				throw new Error('Missing failed channel');
			}

			expect(failure.payload.channel).toBe('database');
			expect(failure.exception).not.toContain('private-original-message');
			unavailable = false;
			await services.retry(failure.id, async (stored) => {
				const job = producers.create(stored.job_name);

				if (!job || !stored.job_id || !stored.handoff) {
					throw new Error('Missing replay identity');
				}

				producers.track(stored.job_name, job);
				await raw.replay(job, stored.payload, stored.job_id, { handoff: stored.handoff });
			});
			await expect(worker.processNext()).resolves.toBe(true);
			expect(mailCalls).toBe(1);
			expect(databaseCalls).toBe(3);
			expect(attempts.map((attempt) => attempt.attempt)).toEqual([1, 1, 2, 1]);
			expect(new Set(attempts.filter((a) => a.channel === 'database').map((a) => a.id)).size).toBe(
				1,
			);
			expect(await services.listRecent()).toEqual([]);
			expect(
				await persistence.run((database) =>
					database.execute({
						text: 'SELECT channel, user_id, tenant_id FROM notification_effects ORDER BY channel',
						params: [],
					}),
				),
			).toEqual([
				{ channel: 'database', user_id: 7, tenant_id: 3 },
				{ channel: 'mail', user_id: 7, tenant_id: 3 },
			]);

			const wrong: unknown = await producer
				.queue(recipient(7), new Notice('not-enqueued'), {
					queue: wrongRegistry,
					delivery,
					payload: { userId: 7, message: 'private-original-message' },
				})
				.catch((error: unknown) => error);

			expect(wrong).toBeInstanceOf(NotificationEnqueueError);

			if (!(wrong instanceof NotificationEnqueueError)) {
				throw new Error('Foreign queue did not reject');
			}

			expect(wrong.acceptedChannels).toEqual([]);
			expect(Number(await client.send('XLEN', [streamQueueKey(keys[1])]))).toBe(0);
			const original = envelopes[0];

			await client.send('XADD', [
				streamQueueKey(keys[1]),
				'*',
				'payload',
				JSON.stringify({ ...original, payload: { ...original.payload, channel: 'database' } }),
			]);
			await expect(worker.processNext()).resolves.toBe(true);
			await client.send('XADD', [
				streamQueueKey(keys[1]),
				'*',
				'payload',
				JSON.stringify(original),
			]);
			await expect(isolatedWorker.processNext()).resolves.toBe(true);
			expect(Number(await client.send('XLEN', [streamDeadLetterKey(keys[1])]))).toBe(2);
			expect(mailCalls).toBe(1);
			expect(databaseCalls).toBe(3);
			expect(resolutions).toBe(4);
		} finally {
			worker.close();
			isolatedWorker.close();
			raw.close();
			wrongRegistry.close();
			for (const key of keys) {
				await client.del(streamQueueKey(key), streamDeadLetterKey(key), streamRetryKey(key));
			}

			client.close();
		}
	});
});

test('sync application queues deliver immediately with isolated channel retry', async () => {
	await withQueuePersistence(async (persistence) => {
		const registry = new JobRegistry();

		const handoff = createQueueHandoff({ key: new Uint8Array(32).fill(37), audience: 'inline' });

		const services = createSystemQueueServices(persistence.invoke, {
			handoff,
			resolveTenant: async (id) => ({ id, slug: 'inline' }),
		});

		const queue = new ResilientQueue(services, registry, { maxAttempts: 2, backoffMs: 0 });

		const selected = createIdentityQueue(queue, registry, handoff, {
			actor: { kind: 'principal', claims: { id: 7 } },
			tenant: { id: 3 },
		});

		const sent: string[] = [];

		let attempts = 0;

		const dispatcher = createNotificationDispatcher(
			{
				async send() {
					expect(currentTenantId()).toBe(3);
					sent.push('mail');
				},
			},
			{
				async create(input) {
					expect(currentTenantId()).toBe(3);

					if (++attempts === 1) {
						throw new Error('Retry database only');
					}

					sent.push('database');

					return { ...input };
				},
			},
		);

		const delivery = createNotificationDelivery<Data>({
			name: 'notification.inline',
			registry,
			resolve(data, context) {
				expect(context.tenant?.id).toBe(3);

				return {
					dispatcher,
					notifiable: recipient(data.userId),
					notification: new WorkerNotice(data.message),
				};
			},
		});

		try {
			await dispatcher.queue(recipient(7), new Notice('inline'), {
				queue: selected,
				delivery,
				payload: { userId: 7, message: 'inline' },
			});
			expect(sent).toEqual(['mail', 'database']);
			expect(attempts).toBe(2);
			expect(await services.listRecent()).toEqual([]);
		} finally {
			await queue.close();
		}
	});
});
