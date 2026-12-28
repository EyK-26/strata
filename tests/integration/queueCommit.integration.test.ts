import { expect, test } from 'bun:test';

import { RedisClient } from 'bun';

import { PersistenceError } from '#core/database/errors';
import { DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { Job } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';
import { resolveQueueRuntimeConfig } from '#core/queue/queueConfig';
import { createProductionQueue } from '#core/queue/queueFactory';
import { createQueueHandoff } from '#core/queue/queueHandoff';
import { createSystemQueueServices } from '#core/queue/queueServices';
import { streamQueueKey } from '#core/queue/redisQueueKeys';

import { createIdentityQueue } from '../helpers/identityQueue';
import { withQueuePersistence } from '../helpers/queuePersistence';

for (const driver of ['sync', 'redis'] as const) {
	test(`${driver} dispatch follows commit and savepoint outcomes with explicit immediate override`, async () => {
		await withQueuePersistence(async (fixture) => {
			const redisUrl = process.env.REDIS_URL;

			const registry = new JobRegistry();

			const seen: number[] = [];

			class Report extends Job<{ value: number }> {
				async handle({ value }: { value: number }) {
					seen.push(value);
				}
			}

			registry.register('report', () => new Report());
			const report = registry.track('report', new Report());

			const runtime = resolveQueueRuntimeConfig({ APP_KEY_PREFIX: crypto.randomUUID() });

			const handoff = createQueueHandoff({ key: new Uint8Array(32).fill(42), audience: 'reports' });

			const failedJobs = createSystemQueueServices(fixture.invoke, { handoff });

			const queue = createProductionQueue(driver, { registry, redisUrl, failedJobs, runtime });

			const sender = createIdentityQueue(queue, registry, handoff, {
				actor: { kind: 'system', policy: 'reports' },
			});

			const redis = driver === 'redis' ? new RedisClient(redisUrl) : undefined;

			const key = streamQueueKey(runtime.queueKeys[1]);

			const values = async () => {
				if (!redis) {
					return [...seen];
				}

				const entries = await redis.send('XRANGE', [key, '-', '+']);

				return entries.map((entry: [string, string[]]) => {
					const data = JSON.parse(entry[1][1] ?? '');

					expect(handoff.verify(data)).toEqual({ actor: { kind: 'system', policy: 'reports' } });

					return data.payload.value;
				});
			};

			try {
				await sender.dispatch(report, { value: 0 });
				await fixture.run(async (db) => {
					await db.transaction(async (tx) => {
						const payload = { value: 1 };

						await sender.dispatch(report, payload);
						payload.value = 999;
						await tx.transaction(async () => sender.dispatch(report, { value: 2 }));
						await expect(
							tx.transaction(async () => {
								await sender.dispatch(report, { value: 3 });
								throw Error('rollback savepoint');
							}),
						).rejects.toThrow('rollback savepoint');
						expect(await values()).toEqual([0]);
					});
					expect(await values()).toEqual([0, 1, 2]);
					await expect(
						db.transaction(async (tx) => {
							await tx.transaction(async () => sender.dispatch(report, { value: 4 }));
							await sender.dispatch(report, { value: 5 }, { immediate: true });
							expect(await values()).toEqual([0, 1, 2, 5]);
							throw Error('rollback root');
						}),
					).rejects.toThrow('rollback root');
					expect(await values()).toEqual([0, 1, 2, 5]);
					for (const rollback of [true, false]) {
						const savepoint = Promise.withResolvers<void>();

						await db.transaction(async (parent) => {
							let delayed: Promise<void> | undefined;

							await parent.transaction((child) => {
								delayed = savepoint.promise.then(() => sender.dispatch(report, { value: 91 }));

								if (rollback) {
									child.requestRollback();
								}
							});
							savepoint.resolve();
							await expect(delayed).rejects.toMatchObject({
								name: 'PersistenceError',
								code: 'DATABASE_TRANSACTION_FINISHED',
							});
						});
						const gate = Promise.withResolvers<void>();

						let late: Promise<void> | undefined;

						await db.transaction((tx) => {
							late = gate.promise.then(() => sender.dispatch(report, { value: 90 }));

							if (rollback) {
								tx.requestRollback();
							}
						});
						gate.resolve();
						await expect(late).rejects.toMatchObject({
							name: 'PersistenceError',
							code: 'DATABASE_TRANSACTION_FINISHED',
						});
						expect(await values()).toEqual([0, 1, 2, 5]);
					}

					const client = new AbortController();

					const events: string[] = [];

					await fixture.application.run(
						{ kind: 'request', signal: client.signal, workspace: { id: 42 } },
						async (scope) => {
							const requestSignal = scope.signal;

							const session = scope.resolve(DATABASE_SESSION_TOKEN);

							const disconnected = Promise.withResolvers<void>();

							const sibling = disconnected.promise.then(async () => {
								expect(scope.signal).toBe(requestSignal);
								await expect(session.execute({ text: 'SELECT 1', params: [] })).rejects.toBe(
									client.signal.reason,
								);
							});

							await session.transaction(async (tx) => {
								tx.afterCommit(async () => {
									client.abort();
									disconnected.resolve();
									await sibling;
									await expect(scope.spawn(() => events.push('escaped'))).rejects.toBe(
										client.signal.reason,
									);
									await expect(
										scope.acquire<number>({
											name: 'request resource',
											open: () => ({ ok: true, value: events.push('opened') }),
											close: () => {},
										}),
									).rejects.toBe(client.signal.reason);
									expect(scope.signal).toBe(requestSignal);
									expect(scope.signal.aborted).toBe(true);
									expect(scope.context.signal.aborted).toBe(false);
									expect(scope.context.workspace?.id).toBe(42);
									events.push('disconnect');
								});
								await sender.dispatch(report, { value: 7 });
								tx.afterCommit(async () => {
									const lifetime = scope.context.signal;

									expect(lifetime.aborted).toBe(false);

									expect(await session.execute({ text: 'SELECT 1 AS id', params: [] })).toEqual([
										{ id: 1 },
									]);
									await session.transaction((next) => {
										next.afterCommit(() => {
											expect(scope.context.signal).toBe(lifetime);
											events.push('nested');
										});
									});
									events.push('complete');
								});
							});
							expect(scope.signal.reason).toBe(client.signal.reason);
						},
					);
					expect(events).toEqual(['disconnect', 'nested', 'complete']);
					expect(await values()).toEqual([0, 1, 2, 5, 7]);
					await db.execute({ text: 'CREATE TABLE commit_probe(id int)', params: [] });
					await expect(
						db.transaction(async (tx) => {
							await tx.execute({ text: 'INSERT INTO commit_probe VALUES(1)', params: [] });
							await sender.dispatch(report, { value: 6 });
							await queue.close?.();
						}),
					).rejects.toMatchObject({ code: 'DATABASE_POST_COMMIT_FAILED', data: 'committed' });
					expect(await db.execute({ text: 'SELECT id FROM commit_probe', params: [] })).toEqual([
						{ id: 1 },
					]);
				});
			} finally {
				await queue.close?.();
				await redis?.del(key);
				redis?.close();
			}
		});
	});
}

test('a Redis publication failure leaves later observers runnable and reports every failed position', async () => {
	await withQueuePersistence(async (fixture) => {
		const redisUrl = process.env.REDIS_URL;

		const registry = new JobRegistry();

		class Report extends Job<{ value: number }> {
			static override readonly jobName = 'report';
			async handle() {}
		}

		class Urgent extends Report {
			override readonly priority = 'high' as const;
		}

		registry.register('report', () => new Report());
		const runtime = resolveQueueRuntimeConfig({ APP_KEY_PREFIX: crypto.randomUUID() });

		const queue = createProductionQueue('redis', {
			registry,
			redisUrl,
			failedJobs: fixture.services,
			runtime,
		});

		const redis = new RedisClient(redisUrl);

		const high = streamQueueKey(runtime.queueKeys[0]);

		const normal = streamQueueKey(runtime.queueKeys[1]);

		const mailFailure = new Error('private mail body');

		const completed: string[] = [];

		try {
			await redis.set(high, 'wrong type');
			await fixture.run(async (db) => {
				const failure = await db
					.transaction(async (tx) => {
						await queue.dispatch(new Urgent(), { value: 1 });
						await tx.transaction(async (child) => {
							await queue.dispatch(new Report(), { value: 2 });
							child.afterCommit(() => {
								throw mailFailure;
							});
						});
						tx.afterCommit(() => {
							completed.push('cache');
						});

						return 7;
					})
					.catch((error: unknown) => error);

				expect(completed).toEqual(['cache']);
				expect(Number(await redis.send('XLEN', [normal]))).toBe(1);

				if (!(failure instanceof PersistenceError)) {
					throw Error('Missing post-commit failure');
				}

				expect(failure.code).toBe('DATABASE_POST_COMMIT_FAILED');
				expect(failure.data).toBe('committed');
				expect(failure.result).toEqual({ ok: true, value: 7 });
				expect(failure.cause).toBeInstanceOf(AggregateError);

				if (!(failure.cause instanceof AggregateError)) {
					throw Error('Expected both causes');
				}

				expect(failure.cause.errors).toHaveLength(2);
				expect(failure.cause.errors[0].message).toContain('WRONGTYPE');
				expect(failure.cause.errors[1]).toBe(mailFailure);
				expect(failure.failedObservers).toEqual([
					{ position: 1, cause: failure.cause.errors[0] },
					{ position: 3, cause: mailFailure },
				]);
				expect(Object.isFrozen(failure.failedObservers)).toBe(true);
				expect(Object.getOwnPropertyDescriptor(failure, 'failedObservers')?.enumerable).toBe(false);
				expect(JSON.stringify(failure)).not.toContain('private');
			});
		} finally {
			await queue.close?.();
			await redis.del(high, normal);
			redis.close();
		}
	});
});
