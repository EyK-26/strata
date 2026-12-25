import { expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AppModule } from '@getstrata/bootstrap/contracts';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '@getstrata/core/contracts/executionOwnership';
import { resourceService } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { DB } from '@getstrata/core/database/model';
import { defineTable } from '@getstrata/core/database/table';
import { Job, type JobContext } from '@getstrata/core/queue';
import { FAILED_JOB_SERVICE_TOKEN } from '@getstrata/core/queue/createAppQueue';
import type { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import type { QueueWorkerTransport } from '@getstrata/core/queue/queueWorkerTransport';
import { listen, RedisClient, SQL } from 'bun';

import type { BootstrapOptions } from '../../../src/bootstrap/application/compose';
import { bootQueueApplication } from '../../../src/cli/commands/queueApplication';
import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { bounded } from '../../fixtures/applicationOwnershipSupport';
import { redisTest } from '../../helpers/infrastructure';
import {
	createIsolatedPostgres,
	type IsolatedPostgres,
	UNOPENED_POSTGRES,
} from '../../helpers/isolatedPostgres';

type LiveApplication = Awaited<ReturnType<typeof bootQueueApplication>>;

type LiveDatabase = 'isolated' | 'unopened';

/** Exercise the live monorepo assembly, without replacing providers or its database graph. */
async function liveWorkspace(
	work: (fixture: {
		database: IsolatedPostgres;
		prefix: string;
		hooks: { registers: number; boots: number; closes: number };
		boot(worker?: boolean, logging?: BootstrapOptions['logging']): Promise<LiveApplication>;
	}) => Promise<void>,
	backend: LiveDatabase = 'isolated',
) {
	const directory = await mkdtemp(join(tmpdir(), 'strata-live-queue-'));

	const originalCwd = process.cwd();

	const prefix = `queue-composition-${crypto.randomUUID()}`;

	const isolated = backend === 'isolated' ? await createIsolatedPostgres('b5_queue') : undefined;

	const urls = {
		isolated: { DATABASE_URL: isolated?.url },
		unopened: { DATABASE_URL: UNOPENED_POSTGRES.url },
	}[backend];

	const changes: Record<string, string | undefined> = {
		APP_ENV: 'local',
		NODE_ENV: 'test',
		FRONTEND_MODE: 'api',
		TENANCY_DRIVER: 'none',
		...urls,
		APP_DATABASE_URL: urls.DATABASE_URL,
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		APP_KEY_PREFIX: prefix,
		REDIS_URL: process.env.REDIS_URL,
		OTEL_SDK_DISABLED: 'true',
		FEATURE_SIEM_EXPORT: 'false',
		SIEM_EXPORT_URL: undefined,
		SESSION_SECRET: 'queue-composition-fixture-secret-32-characters',
		QUEUE_MAX_ATTEMPTS: '1',
		QUEUE_BACKOFF_MS: '0',
		QUEUE_VISIBILITY_MS: '1000',
	};

	const previous = Object.fromEntries(Object.keys(changes).map((key) => [key, process.env[key]]));

	const hooks = { registers: 0, boots: 0, closes: 0 };

	const applications: LiveApplication[] = [];

	let failure: unknown;

	try {
		await mkdir(join(directory, 'src/jobs'), { recursive: true });
		process.chdir(directory);
		for (const [key, value] of Object.entries(changes)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}

		const modules: AppModule[] = [
			{
				name: 'queue-composition-witness',
				providers: [
					resourceService(createServiceToken<string>('queue-composition'), {
						create: () => ({
							name: 'queue-composition-provider',
							open() {
								hooks.registers++;
								hooks.boots++;

								return { ok: true, value: 'witness' };
							},
							close() {
								hooks.closes++;
							},
						}),
					}),
				],
			},
		];

		await work({
			get database() {
				if (!isolated) {
					throw new Error(`The ${backend} workspace has no isolated PostgreSQL database.`);
				}

				return isolated;
			},
			prefix,
			hooks,
			boot: async (worker = false, logging) => {
				const application = await bootQueueApplication(worker, { modules, logging });

				applications.push(application);

				return application;
			},
		});
	} catch (error) {
		failure = error;
	}
	const errors: unknown[] = failure === undefined ? [] : [failure];

	for (const app of applications.reverse()) {
		try {
			const result = await app.application.stop();

			if (!result.successful) {
				throw new Error('Live queue application cleanup did not settle cleanly');
			}
		} catch (error) {
			errors.push(error);
		}
	}

	try {
		process.chdir(originalCwd);
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}

		await rm(directory, { recursive: true, force: true });
	} catch (error) {
		errors.push(error);
	}

	try {
		await isolated?.drop();
	} catch (error) {
		errors.push(error);
	}

	if (errors.length === 1) {
		throw errors[0];
	}

	if (errors.length) {
		throw new AggregateError(errors, 'Live queue operation and owned cleanup failed');
	}
}

async function schema(app: LiveApplication) {
	await app.invoke({ kind: 'command' }, async ({ database }) => {
		await database.execute({
			// The shape of fixture migration 0008.
			text: 'CREATE TABLE failed_job(id BIGSERIAL PRIMARY KEY,job_name VARCHAR(255) NOT NULL,job_id TEXT NOT NULL,handoff TEXT,delivery_key TEXT UNIQUE,payload JSONB NOT NULL,exception TEXT NOT NULL,failed_at TIMESTAMPTZ NOT NULL DEFAULT NOW())',
			params: [],
		});
		await database.execute({ text: 'CREATE TABLE queue_effects(id INTEGER NOT NULL)', params: [] });
	});
}

/** The committed effects, read over a connection that is independent of the application's pool. */
async function nativeEffects(database: IsolatedPostgres) {
	const sql = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

	try {
		return await sql.unsafe('SELECT id::int AS id FROM queue_effects ORDER BY id');
	} finally {
		await sql.close();
	}
}

function liveJob(name: string, contexts: JobContext[], registry: JobRegistry) {
	class CompositionJob extends Job<{ id: number; fail?: boolean }> {
		static override readonly jobName = name;
		override readonly maxAttempts = 1;
		override async handle(payload: { id: number; fail?: boolean }, context?: JobContext) {
			if (!context?.database) {
				throw new Error('Composition job must receive its selected application database');
			}

			contexts.push(context);

			if (payload.fail) {
				throw new Error('queue composition failure sentinel');
			}

			await context.database.execute({
				text: 'INSERT INTO queue_effects VALUES ($1)',
				params: [payload.id],
			});
		}
	}

	registry.register(name, () => new CompositionJob());

	return CompositionJob;
}

for (const mode of ['missing-database', 'non-postgres-url', 'missing-worker-redis'] as const) {
	test(`live queue assembly rejects ${mode} before provider/native acquisition`, async () => {
		// The database URL is unreachable: acquiring it would fail with a connection error instead of
		// the configuration error asserted here.
		await liveWorkspace(async ({ boot, hooks }) => {
			if (mode === 'missing-database') {
				delete process.env.DATABASE_URL;
			}

			if (mode === 'non-postgres-url') {
				process.env.DATABASE_URL = 'sqlite://./storage/app.sqlite';
			}

			if (mode === 'missing-worker-redis') {
				delete process.env.REDIS_URL;
			}

			await expect(boot(mode === 'missing-worker-redis')).rejects.toThrow(
				mode === 'missing-database'
					? 'Queue commands require DATABASE_URL.'
					: mode === 'non-postgres-url'
						? 'Queue commands require DATABASE_URL to be a postgres:// or postgresql:// URL.'
						: 'queue:work requires REDIS_URL.',
			);
			expect(hooks).toEqual({ registers: 0, boots: 0, closes: 0 });
		}, 'unopened');
	});
}

test('the queue entrypoint gives post-commit observers its configured budget', async () => {
	await liveWorkspace(async ({ boot }) => {
		const previous = process.env.POST_COMMIT_TIMEOUT_MS;

		process.env.POST_COMMIT_TIMEOUT_MS = '1137';
		let application: LiveApplication;

		try {
			application = await boot();
		} finally {
			if (previous === undefined) {
				delete process.env.POST_COMMIT_TIMEOUT_MS;
			} else {
				process.env.POST_COMMIT_TIMEOUT_MS = previous;
			}
		}

		const clock = spyOn(Date, 'now').mockReturnValue(50_000);

		try {
			const remaining = await application.application.run(async (scope) => {
				let observed: number | undefined;

				await scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN).afterCommit(async () => {
					observed = (scope.context.deadlineAtMs ?? Number.NaN) - Date.now();
				});

				return observed;
			});

			expect(remaining).toBe(1137);
		} finally {
			clock.mockRestore();
		}
	});
});

test('the queue:work transport exposes its worker Redis outage metrics', async () => {
	await liveWorkspace(async ({ boot }) => {
		// A Redis peer that closes every connection: the worker sees a real native outage.
		const peer = listen({
			hostname: '127.0.0.1',
			port: 0,
			socket: {
				open(socket) {
					socket.end();
				},
				data() {},
			},
		});

		process.env.REDIS_URL = `redis://127.0.0.1:${peer.port}`;

		try {
			const lost = Promise.withResolvers<unknown>();

			let transport: QueueWorkerTransport | undefined;

			// The worker logs through the application's own logger.
			const application = await boot(true, {
				sink: {
					write(line) {
						if (transport && line.includes('"message":"Queue Redis connection lost"')) {
							lost.resolve(transport.connectionMetrics());
						}
					},
				},
			});

			await schema(application);
			transport = application.worker;

			if (!transport) {
				throw new Error('queue:work boot did not configure its worker transport');
			}

			expect(transport.snapshot()?.running).toBe(false);
			expect(transport.connectionMetrics()).toEqual({ outages: 0, unavailable: false });
			const running = transport.start();

			expect(await bounded(lost.promise, 'worker reports the Redis outage')).toEqual({
				outages: 1,
				unavailable: true,
			});
			expect(Object.isFrozen(transport.connectionMetrics())).toBe(true);
			expect((await application.application.stop()).successful).toBe(true);
			await running;
			expect(transport.snapshot()?.closed).toBe(true);
			expect(transport.connectionMetrics()).toEqual({ outages: 1, unavailable: true });
		} finally {
			peer.stop(true);
		}
	});
});

test('live PostgreSQL queue assembly owns genuine selected failed-job operations, replay and one settled stop', async () => {
	await liveWorkspace(async ({ boot, hooks, database, prefix }) => {
		const app = await boot();

		expect(app.application).toBe(app.context.application);
		expect(app.invoke).toBe(app.context.invoke);
		const effects = defineTable<{ id: number }, 'id'>({
			name: 'queue_effects',
			primaryKey: 'id',
			columns: ['id'],
		});

		expect(() => DB.table(effects)).toThrow('active model scope');
		expect(app.worker).toBeUndefined();
		expect(hooks).toEqual({ registers: 1, boots: 1, closes: 0 });
		expect(app.queueServices).toBe(app.context.container.resolve(FAILED_JOB_SERVICE_TOKEN));
		await schema(app);
		await app.context.invoke({ kind: 'command' }, async () => {
			expect(await DB.table(effects).count()).toBe(0);
		});
		expect(() => DB.table(effects)).toThrow('active model scope');
		const contexts: JobContext[] = [];

		const CompositionJob = liveJob(`${prefix}.recovery`, contexts, app.registry);

		const failed = await app.queueServices.recordFailure({
			jobName: CompositionJob.jobName,
			jobId: 'composition-7',
			payload: { id: 7 },
			exception: 'recorded fixture failure',
		});

		const listed = await app.queueServices.listRecent();

		expect(listed).toHaveLength(1);
		expect(listed[0]?.payload).toEqual({ id: 7 });
		const replayed = await app.queueServices.retry(failed.id, async (row) => {
			expect(row.id).toBe(failed.id);
			expect(row.payload).toEqual({ id: 7 });
			await app.queue.dispatch(new CompositionJob(), { id: 7 });
		});

		expect(replayed.id).toBe(failed.id);
		expect(await app.queueServices.listRecent()).toEqual([]);
		expect(await nativeEffects(database)).toEqual([{ id: 7 }]);
		expect(contexts).toHaveLength(1);
		const selected = contexts[0]?.database;

		if (!selected) {
			throw new Error('Actual job did not receive selected SQL');
		}

		await expect(
			selected.execute({ text: 'INSERT INTO queue_effects VALUES (99)', params: [] }),
		).rejects.toThrow();
		const held = await app.queueServices.recordFailure({
			jobName: CompositionJob.jobName,
			jobId: 'composition-8',
			payload: { id: 8 },
			exception: 'retain until admission',
		});

		const refusal = new Error('replay admission refused');

		await expect(
			app.queueServices.retry(held.id, async () => {
				throw refusal;
			}),
		).rejects.toBe(refusal);
		expect((await app.queueServices.listRecent())[0]?.id).toBe(held.id);
		await app.queueServices.delete(held.id);
		expect(await app.queueServices.listRecent()).toEqual([]);
		for (const id of [9, 10]) {
			await app.queueServices.recordFailure({
				jobName: CompositionJob.jobName,
				jobId: `composition-${id}`,
				payload: { id },
				exception: 'flush fixture',
			});
		}

		expect(await app.queueServices.flush()).toBe(2);
		expect(await app.queueServices.listRecent()).toEqual([]);
		expect(await nativeEffects(database)).toEqual([{ id: 7 }]);
		const result = await app.application.stop();

		expect(result.successful).toBe(true);
		expect(result.snapshot.retainedResources).toEqual([]);
		expect(hooks.closes).toBe(1);
		expect(await app.application.stop()).toBe(result);
		await app.context.dispose();
		expect(hooks.closes).toBe(1);
		await expect(app.queueServices.listRecent()).rejects.toThrow('APPLICATION_NOT_READY');
	});
});

async function ownedRedisKeys(client: RedisClient, prefix: string): Promise<string[]> {
	const keys: string[] = [];

	let cursor = '0';

	for (let scans = 0; scans < 1000; scans++) {
		const result = await client.send('SCAN', [cursor, 'MATCH', `${prefix}:*`, 'COUNT', '100']);

		if (!Array.isArray(result) || typeof result[0] !== 'string' || !Array.isArray(result[1])) {
			throw new Error('Invalid owned Redis SCAN result');
		}

		cursor = result[0];
		for (const key of result[1]) {
			if (typeof key !== 'string' || !key.startsWith(`${prefix}:`)) {
				throw new Error('Redis key escaped fixture namespace');
			}

			keys.push(key);
		}

		if (cursor === '0') {
			return [...new Set(keys)];
		}
	}

	throw new Error('Owned Redis SCAN did not settle within its finite budget');
}

redisTest(
	'live Redis worker performs bounded isolated polls and selected PostgreSQL failure recovery before owned shutdown',
	async () => {
		const redisUrl = process.env.REDIS_URL;

		if (!redisUrl) {
			throw new Error('Existing owned Redis fixture is required');
		}

		await liveWorkspace(async ({ boot, hooks, database, prefix }) => {
			process.env.QUEUE_DRIVER = 'redis';
			const client = new RedisClient(redisUrl);

			let app: LiveApplication | undefined;

			let failure: unknown;

			try {
				expect(await ownedRedisKeys(client, prefix)).toEqual([]);
				app = await boot(true);
				await schema(app);
				const actual = app.worker;

				if (!actual || !('processNext' in actual) || typeof actual.processNext !== 'function') {
					throw new Error('Original application-owned worker lacks bounded polling');
				}

				const worker = actual as QueueWorkerTransport;

				const contexts: JobContext[] = [];

				const CompositionJob = liveJob(`${prefix}.native`, contexts, app.registry);

				const foreign = `${prefix}:foreign:queue:default:stream`;

				await client.send('XADD', [
					foreign,
					'*',
					'payload',
					JSON.stringify({
						name: CompositionJob.jobName,
						jobId: `${foreign}/${crypto.randomUUID()}`,
						payload: { id: 99 },
						attempts: 0,
					}),
				]);
				await app.queue.dispatch(new CompositionJob(), { id: 1 });
				expect(await bounded(worker.processNext(), 'native bounded Redis job')).toBe(true);
				expect(await nativeEffects(database)).toEqual([{ id: 1 }]);
				await app.queue.dispatch(new CompositionJob(), { id: 2, fail: true });
				expect(await bounded(worker.processNext(), 'native bounded Redis failure')).toBe(true);
				const failures = await app.queueServices.listRecent();

				expect(failures).toHaveLength(1);
				const failed = failures[0];

				if (!failed?.job_id) {
					throw new Error('Native worker did not preserve failed job identity');
				}

				expect(failed.exception).toContain('queue composition failure sentinel');
				expect(failed.payload).toEqual({ id: 2, fail: true });
				expect(failed.job_id.startsWith(`${prefix}:queue:default:stream/`)).toBe(true);
				const replayer = app.queueCapabilities.failedJobs;

				if (!replayer) {
					throw new Error('Actual Streams queue lacks failed-job replay');
				}

				await app.queueServices.retry(failed.id, async (row) => {
					expect(row.job_id).toBe(failed.job_id);
					await replayer.retryFailedJob(new CompositionJob(), { ...row, payload: { id: 2 } });
				});
				expect(await bounded(worker.processNext(), 'native recovered Redis job')).toBe(true);
				expect(await app.queueServices.listRecent()).toEqual([]);
				expect(await nativeEffects(database)).toEqual([{ id: 1 }, { id: 2 }]);
				expect(contexts).toHaveLength(3);
				expect(contexts[2]?.jobId).toBe(failed.job_id);

				const stream = `${prefix}:queue:default:stream`;

				const expiredId = `${stream}/${crypto.randomUUID()}`;

				await client.send('XADD', [
					stream,
					'*',
					'payload',
					JSON.stringify({
						name: CompositionJob.jobName,
						payload: { id: 3 },
						jobId: expiredId,
						attempts: 0,
						deadlineAtMs: 1,
					}),
				]);
				expect(await bounded(worker.processNext(), 'expired CLI worker job')).toBe(true);
				expect(contexts).toHaveLength(3);
				expect(await nativeEffects(database)).toEqual([{ id: 1 }, { id: 2 }]);
				expect(await app.queueServices.listRecent()).toEqual([
					expect.objectContaining({
						job_id: expiredId,
						exception: 'Streams job deadline exceeded',
						payload: { id: 3 },
					}),
				]);
				expect(await client.send('XLEN', [stream])).toBe(0);

				expect(await client.send('XLEN', [foreign])).toBe(1);
				const stopped = await app.application.stop();

				expect(stopped.successful).toBe(true);
				expect(stopped.snapshot.retainedResources).toEqual([]);
				expect(hooks.closes).toBe(1);
				expect(await app.application.stop()).toBe(stopped);
				await expect(worker.processNext()).rejects.toThrow('bounded admission');
				await expect(worker.start()).rejects.toThrow('not available for admission');
				expect(await client.send('XLEN', [foreign])).toBe(1);
			} catch (error) {
				failure = error;
			}
			const cleanupErrors: unknown[] = failure === undefined ? [] : [failure];

			try {
				if (app && !(await app.application.stop()).successful) {
					throw new Error('Live Redis queue application did not stop cleanly');
				}
			} catch (error) {
				cleanupErrors.push(error);
			}
			try {
				const keys = await ownedRedisKeys(client, prefix);

				if (keys.length) {
					await client.send('DEL', keys);
				}

				expect(await ownedRedisKeys(client, prefix)).toEqual([]);
			} catch (error) {
				cleanupErrors.push(error);
			}
			try {
				client.close();
			} catch (error) {
				cleanupErrors.push(error);
			}

			if (cleanupErrors.length === 1) {
				throw cleanupErrors[0];
			}

			if (cleanupErrors.length) {
				throw new AggregateError(
					cleanupErrors,
					'Live Redis queue operation and owned cleanup failed',
				);
			}
		});
	},
);

for (const scheme of ['postgresql', 'postgres']) {
	test(`live queue assembly boots its original native pool for a ${scheme}:// URL, read-only selection and owned stop`, async () => {
		await liveWorkspace(async ({ boot, hooks }) => {
			process.env.DATABASE_URL = process.env.DATABASE_URL?.replace(/^[a-z]+:/i, `${scheme}:`);
			const app = await boot();

			expect(hooks).toEqual({ registers: 1, boots: 1, closes: 0 });
			const result = await app.invoke({ kind: 'command' }, async ({ database }) => ({
				rows: await database.execute<{ value: number }>({
					text: 'SELECT 1 AS value',
					params: [],
				}),
			}));

			expect(result).toEqual({
				rows: [{ value: 1 }],
			});
			const stopped = await app.application.stop();

			expect(stopped.successful).toBe(true);
			expect(stopped.snapshot.retainedResources).toEqual([]);
			expect(await app.application.stop()).toBe(stopped);
			expect(hooks.closes).toBe(1);
		});
	});
}
