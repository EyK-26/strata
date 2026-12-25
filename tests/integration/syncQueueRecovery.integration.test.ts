import { describe, expect, spyOn, test } from 'bun:test';

import { Job, type JobContext } from '@getstrata/core/queue';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import { createQueueHandoff } from '@getstrata/core/queue/queueHandoff';
import { createSystemQueueServices } from '@getstrata/core/queue/queueServices';
import { ResilientQueue } from '@getstrata/core/queue/resilientQueue';
import type { FailedJobRecord } from '@getstrata/core/queue/types';

import {
	type QueueCommandApplication,
	queueRetryCommand,
} from '../../packages/strata-cli/src/queueFailed';
import { withQueuePersistence } from '../helpers/queuePersistence';

const immediate = { maxAttempts: 3, backoffMs: 2_147_483_647 };

function register(registry: JobRegistry, job: Job, name = 'sync.work') {
	registry.register(name, () => job);

	return registry.track(name, job);
}

describe('inline application queue admission and recovery', () => {
	test('native writes finish with stable identity and immediate retries', async () => {
		await withQueuePersistence(async ({ services, run }) => {
			await run((database) =>
				database.execute({
					text: 'CREATE TABLE sync_effect (attempt INTEGER PRIMARY KEY)',
					params: [],
				}),
			);
			const attempts: number[] = [];

			const ids: string[] = [];

			class Recover extends Job {
				override readonly backoffMs = 2_147_483_647;
				async handle(_payload: object, context?: JobContext) {
					if (!context?.database || context.attempt === undefined) {
						throw new Error('Missing application attempt context.');
					}

					attempts.push(context.attempt);
					ids.push(context.jobId);
					await context.database.execute({
						text: 'INSERT INTO sync_effect (attempt) VALUES ($1)',
						params: [context.attempt],
					});

					if (context.attempt < 3) {
						throw new Error('retry inline');
					}
				}
			}

			const registry = new JobRegistry();

			const queue = new ResilientQueue(services, registry, immediate);

			try {
				expect(await queue.dispatch(register(registry, new Recover()), {})).toBeUndefined();
				expect(attempts).toEqual([1, 2, 3]);
				expect(new Set(ids).size).toBe(1);
				expect(
					await run((database) =>
						database.execute({
							text: 'SELECT attempt FROM sync_effect ORDER BY attempt',
							params: [],
						}),
					),
				).toEqual([{ attempt: 1 }, { attempt: 2 }, { attempt: 3 }]);
				expect(await services.listRecent()).toEqual([]);
			} finally {
				await queue.close();
			}
		});
	}, 5_000);

	test('terminal failure resolves after native recovery is recorded', async () => {
		await withQueuePersistence(async ({ services }) => {
			let attempts = 0;

			class Fails extends Job {
				async handle() {
					attempts++;
					throw new Error('terminal inline failure');
				}
			}

			const registry = new JobRegistry();

			const queue = new ResilientQueue(services, registry, immediate);

			try {
				await queue.dispatch(register(registry, new Fails()), { marker: 'retained' });
				expect(attempts).toBe(3);
				const rows = await services.listRecent();

				expect(rows).toHaveLength(1);
				expect(rows[0]).toMatchObject({
					job_name: 'sync.work',
					payload: { marker: 'retained' },
					exception: expect.stringContaining('terminal inline failure'),
				});
			} finally {
				await queue.close();
			}
		});
	}, 5_000);

	test('refuses invalid handoff, unknown jobs and malformed payload', async () => {
		await withQueuePersistence(async (fixture) => {
			const handoff = createQueueHandoff({
				key: new Uint8Array(32).fill(17),
				audience: 'sync-admission',
			});

			const services = createSystemQueueServices(fixture.invoke, { handoff });

			let calls = 0;

			class Work extends Job {
				async handle() {
					calls++;
				}
			}

			const registry = new JobRegistry();

			const queue = new ResilientQueue(services, registry, immediate);

			const job = register(registry, new Work());

			try {
				await expect(queue.dispatch(job, {}, { handoff: 'invalid' })).rejects.toThrow(
					'Queue handoff is invalid',
				);
				await expect(queue.dispatch(new Work(), {})).rejects.toThrow('not registered');
				await expect(queue.dispatch(registry.track('missing.job', new Work()), {})).rejects.toThrow(
					'not registered',
				);
				await expect(queue.dispatch(job, { invalid: () => {} })).rejects.toThrow();
				expect(calls).toBe(0);
				expect(await services.listRecent()).toEqual([]);
			} finally {
				await queue.close();
			}
		});
	});

	test('execution startup, teardown and failure storage errors remain caller-visible', async () => {
		await withQueuePersistence(async (fixture) => {
			const registry = new JobRegistry();

			let calls = 0;

			let handlerFails = false;

			class Work extends Job {
				async handle() {
					calls++;

					if (handlerFails) {
						throw new Error('handler failed before teardown');
					}
				}
			}

			const job = register(registry, new Work());

			for (const phase of ['startup', 'teardown', 'handler-teardown']) {
				handlerFails = phase === 'handler-teardown';
				const failure = new Error(`execution ${phase}`);

				const services = createSystemQueueServices(async (envelope, work, options) => {
					if (envelope.kind === 'job') {
						if (phase !== 'startup') {
							try {
								await fixture.invoke(envelope, work, options);
							} catch {
								// Simulate infrastructure replacing a handler error during teardown.
								throw failure;
							}
						}

						throw failure;
					}

					return fixture.invoke(envelope, work, options);
				});

				const queue = new ResilientQueue(services, registry, immediate);

				try {
					await expect(queue.dispatch(job, {})).rejects.toBe(failure);
					expect(await services.listRecent()).toEqual([]);
				} finally {
					await queue.close();
				}
			}

			// Successful handler work must not be repeated after teardown failed.
			expect(calls).toBe(2);

			class Fails extends Job {
				override readonly maxAttempts = 1;
				async handle() {
					throw new Error('handler failure');
				}
			}

			const failed = register(registry, new Fails(), 'sync.failure');

			await fixture.run((database) =>
				database.execute({ text: 'DROP TABLE failed_job', params: [] }),
			);
			const queue = new ResilientQueue(fixture.services, registry, immediate);

			try {
				await expect(queue.dispatch(failed, {})).rejects.toThrow();
			} finally {
				await queue.close();
			}
		});
	});

	test('inline retry refreshes the original row', async () => {
		await withQueuePersistence(async (fixture) => {
			const registry = new JobRegistry();

			let calls = 0;

			const ids: string[] = [];

			class Fails extends Job {
				async handle(_payload: object, context?: JobContext) {
					calls++;

					if (context) {
						ids.push(context.jobId);
					}

					throw new Error('retry failed again');
				}
			}

			register(registry, new Fails());
			const queue = new ResilientQueue(fixture.services, registry, immediate);

			const original = await fixture.services.recordFailure({
				jobName: 'sync.work',
				jobId: 'original-logical-id',
				payload: { marker: 'original' },
				exception: 'old exception',
			});

			const snapshots: FailedJobRecord[][] = [];

			const output = spyOn(console, 'log').mockImplementation(() => {});

			const app: QueueCommandApplication = {
				...fixture,
				queueCapabilities: queue.capabilities,
				registry,
				queueServices: {
					...fixture.services,
					retry: async (id, admit) => {
						const retried = await fixture.services.retry(id, admit);

						snapshots.push(await fixture.services.listRecent());

						return retried;
					},
				},
			};

			try {
				await queueRetryCommand(String(original.id), async () => app);
				expect(output).toHaveBeenCalledWith(
					`Failed job #${original.id} failed again; recovery record retained.`,
				);
				expect(calls).toBe(3);
				expect(new Set(ids).size).toBe(1);
				expect(snapshots).toHaveLength(1);
				expect(snapshots[0]).toHaveLength(1);
				expect(snapshots[0]?.[0]).toMatchObject({
					id: original.id,
					job_id: 'original-logical-id',
					payload: { marker: 'original' },
					exception: expect.stringContaining('retry failed again'),
				});
				expect(snapshots[0]?.[0]?.failed_at).toBeInstanceOf(Date);
			} finally {
				output.mockRestore();
				await queue.close();
			}
		});
	}, 5_000);

	test('successful replay deletes the original after native work finishes', async () => {
		await withQueuePersistence(async ({ services }) => {
			const registry = new JobRegistry();

			let calls = 0;

			class Work extends Job {
				async handle() {
					expect(await services.listRecent()).toHaveLength(1);
					calls++;
				}
			}

			const job = register(registry, new Work());

			const queue = new ResilientQueue(services, registry, immediate);

			const row = await services.recordFailure({
				jobName: 'sync.work',
				jobId: 'original-success',
				payload: {},
				exception: 'original',
			});

			const refreshed = await services.recordRetryFailure(row.id, {
				jobName: 'sync.work',
				jobId: 'original-success',
				payload: {},
				exception: 'refreshed diagnostics',
			});

			expect(refreshed.job_id).toBe('original-success');
			expect(refreshed.failed_at).toBeInstanceOf(Date);

			try {
				await services.retry(row.id, (record) => queue.retryFailedJob(job, record));
				expect(calls).toBe(1);
				expect(await services.listRecent()).toEqual([]);
				await expect(
					services.recordRetryFailure(row.id, {
						jobName: 'sync.work',
						jobId: 'late-retry',
						payload: {},
						exception: 'late failure',
					}),
				).rejects.toThrow(`failed_job ${row.id} was not found.`);
				expect(await services.listRecent()).toEqual([]);
			} finally {
				await queue.close();
			}
		});
	});
	test('registered factory failure records once and resolves', async () => {
		await withQueuePersistence(async ({ services }) => {
			let factories = 0;

			class Work extends Job {
				async handle() {
					throw new Error('A failed factory must not reach a handler.');
				}
			}

			const registry = new JobRegistry();

			registry.register('sync.factory', () => {
				factories++;
				throw new Error('registered factory failed');
			});
			const queue = new ResilientQueue(services, registry, immediate);

			try {
				await queue.dispatch(registry.track('sync.factory', new Work()), {});
				expect(factories).toBe(1);
				expect(await services.listRecent()).toEqual([
					expect.objectContaining({
						job_name: 'sync.factory',
						exception: expect.stringContaining('registered factory failed'),
					}),
				]);
			} finally {
				await queue.close();
			}
		});
	});

	test('signed tenant lookup retries and records permanent failure', async () => {
		await withQueuePersistence(async (fixture) => {
			const handoff = createQueueHandoff({
				key: new Uint8Array(32).fill(19),
				audience: 'sync-tenant',
			});

			let lookups = 0;

			let missing = false;

			const services = createSystemQueueServices(fixture.invoke, {
				handoff,
				resolveTenant: async (id) => {
					lookups++;

					if (missing) {
						return null;
					}

					if (lookups === 1) {
						throw new Error('transient lookup failure');
					}

					return { id, slug: 'tenant-two' };
				},
			});

			let handled = 0;

			class Work extends Job {
				async handle(_payload: object, context?: JobContext) {
					expect(context?.tenant?.id).toBe(2);
					expect(context?.attempt).toBe(2);
					handled++;
				}
			}

			const registry = new JobRegistry();

			const job = register(registry, new Work());

			const queue = new ResilientQueue(services, registry, immediate);

			const options = {
				handoff: handoff.seal(
					'sync.work',
					{},
					{
						actor: { kind: 'system', policy: 'sync.test' },
						tenant: { id: 2 },
					},
				),
			};

			try {
				await queue.dispatch(job, {}, options);
				expect(lookups).toBe(2);
				expect(handled).toBe(1);
				expect(await services.listRecent()).toEqual([]);
				missing = true;
				await queue.dispatch(job, {}, options);
				expect(lookups).toBe(3);
				expect(handled).toBe(1);
				expect(await services.listRecent()).toEqual([
					expect.objectContaining({
						handoff: options.handoff,
						exception: expect.stringContaining('tenant could not be resolved'),
					}),
				]);
			} finally {
				await queue.close();
			}
		});
	}, 5_000);

	test('refused recovery keeps the original row without executing', async () => {
		await withQueuePersistence(async (fixture) => {
			const handoff = createQueueHandoff({
				key: new Uint8Array(32).fill(23),
				audience: 'sync-refused-replay',
			});

			const services = createSystemQueueServices(fixture.invoke, { handoff });

			let handled = 0;

			class Work extends Job {
				async handle() {
					handled++;
				}
			}

			const registry = new JobRegistry();

			const job = register(registry, new Work());

			const queue = new ResilientQueue(services, registry, immediate);

			const row = await services.recordFailure({
				jobName: 'sync.work',
				jobId: 'refused-original',
				handoff: 'invalid',
				payload: { marker: 'retained' },
				exception: 'original',
			});

			try {
				await expect(
					services.retry(row.id, (record) => queue.retryFailedJob(job, record)),
				).rejects.toThrow('Queue handoff is invalid');
				expect(await services.listRecent()).toEqual([row]);
				expect(handled).toBe(0);
			} finally {
				await queue.close();
			}
		});
	});

	test('a row whose payload is a JSON string is listed as stored and its replay is refused', async () => {
		await withQueuePersistence(async ({ services, run }) => {
			const encoded = JSON.stringify({ marker: 'encoded' });

			await run((database) =>
				database.execute({
					text: "INSERT INTO failed_job (job_name, job_id, payload, exception) VALUES ('sync.work', 'string-payload', to_jsonb($1::text), 'original')",
					params: [encoded],
				}),
			);
			let handled = 0;

			class Work extends Job {
				async handle() {
					handled++;
				}
			}

			const registry = new JobRegistry();

			const job = register(registry, new Work());

			const queue = new ResilientQueue(services, registry, immediate);

			try {
				const [row] = await services.listRecent();

				expect(row?.payload).toBe(encoded as never);

				if (!row) {
					throw new Error('The fixture row was not listed.');
				}

				await expect(
					services.retry(row.id, (record) => queue.retryFailedJob(job, record)),
				).rejects.toThrow('Queue job payload must be a plain object, not a string.');
				expect(await services.listRecent()).toEqual([row]);
				expect(handled).toBe(0);
			} finally {
				await queue.close();
			}
		});
	});

	test('recovery requires matching job registration and a recorder', async () => {
		await withQueuePersistence(async ({ services }) => {
			const registry = new JobRegistry();

			class Work extends Job {
				async handle() {
					throw new Error('Must refuse before executing.');
				}
			}

			const job = register(registry, new Work());

			const row = await services.recordFailure({
				jobName: 'another.job',
				jobId: 'another-job',
				payload: {},
				exception: 'original',
			});

			const queue = new ResilientQueue(services, registry, immediate);

			try {
				await expect(queue.retryFailedJob(job, row)).rejects.toThrow('does not match');
				expect(await services.listRecent()).toEqual([row]);
			} finally {
				await queue.close();
			}
		});
	});

	test('native recovery update failure rejects and retains the original', async () => {
		await withQueuePersistence(async ({ services, run }) => {
			const registry = new JobRegistry();

			let calls = 0;

			class Fails extends Job {
				override readonly maxAttempts = 1;
				async handle() {
					calls++;
					throw new Error('new failure');
				}
			}

			const job = register(registry, new Fails());

			const row = await services.recordFailure({
				jobName: 'sync.work',
				jobId: 'unchanged',
				payload: {},
				exception: 'original',
			});

			await run((database) =>
				database.execute({
					text: `ALTER TABLE failed_job ADD CONSTRAINT original_only
						CHECK (exception = 'original')`,
					params: [],
				}),
			);
			const queue = new ResilientQueue(services, registry, immediate);

			try {
				await expect(
					services.retry(row.id, (record) => queue.retryFailedJob(job, record)),
				).rejects.toThrow();
				expect(calls).toBe(1);
				expect(await services.listRecent()).toEqual([row]);
			} finally {
				await queue.close();
			}
		});
	});
});
