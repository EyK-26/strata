import { expect, spyOn, test } from 'bun:test';

import { listen, RedisClient, SQL } from 'bun';

import type { AppModule } from '#bootstrap/contracts';
import { defineJob } from '#bootstrap/jobs';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '#core/contracts/executionOwnership';
import { FAILED_JOB_SERVICE_TOKEN } from '#core/contracts/serviceTokens';
import { resourceService } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import { createFrameworkSchemaMigration } from '#core/database/migrations/runner';
import { DB } from '#core/database/model';
import { defineTable } from '#core/database/table';
import { serializeQueueJobEnvelope } from '#core/queue/jobEnvelope';
import { withoutOverlapping } from '#core/queue/jobMiddleware';
import type { QueueWorkerTransport } from '#core/queue/queueWorkerTransport';

import type { BootMode, BootstrappedApp } from '../../../src/bootstrap/application/compose';
import {
	type ApplicationInput,
	buildApplication,
} from '../../../src/bootstrap/application/definition';
import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { bounded } from '../../fixtures/applicationOwnershipSupport';
import { redisTest } from '../../helpers/infrastructure';
import {
	createIsolatedPostgres,
	type IsolatedPostgres,
	UNOPENED_POSTGRES,
} from '../../helpers/isolatedPostgres';
import {
	createQueueApplicationRoot,
	queueApplication,
	recordedRuns,
	RecordRunJob,
} from '../../helpers/queueApplication';

type LiveApplication = BootstrappedApp;

type ApplicationJobs = NonNullable<ApplicationInput<undefined>['register']>['jobs'];

type LiveDatabase = 'isolated' | 'unopened';

/** Boots the queue application, without replacing providers or its database graph. */
async function liveWorkspace(
	work: (fixture: {
		database: IsolatedPostgres;
		prefix: string;
		hooks: { registers: number; boots: number; closes: number };
		boot<M extends BootMode = 'command'>(
			mode?: M,
			log?: (line: string) => void,
			jobs?: ApplicationJobs,
		): Promise<Extract<LiveApplication, { mode: M }>>;
	}) => Promise<void>,
	backend: LiveDatabase = 'isolated',
) {
	const directory = await createQueueApplicationRoot();

	recordedRuns.length = 0;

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
			boot: async <M extends BootMode = 'command'>(
				mode?: M,
				log?: (line: string) => void,
				jobs: ApplicationJobs = [RecordRunJob],
			) => {
				const composed = await buildApplication(
					queueApplication({
						register: { modules, jobs },
						...(log ? { logging: { sink: { write: log } } } : {}),
					}),
					{ root: directory.root },
				);

				const application = await composed.boot<M>({ mode });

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
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}

		await directory.remove();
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

async function schema(database: IsolatedPostgres) {
	const sql = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

	try {
		await createFrameworkSchemaMigration('0001_framework').up(sql);
		await sql.unsafe('CREATE TABLE queue_effects(id INTEGER NOT NULL)');
	} finally {
		await sql.close();
	}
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

test('a worker boot without REDIS_URL fails before provider or native acquisition', async () => {
	// The database URL is unreachable: acquiring it would fail with a connection error instead.
	await liveWorkspace(async ({ boot, hooks }) => {
		delete process.env.REDIS_URL;

		await expect(boot('worker')).rejects.toThrow('queue:work requires REDIS_URL.');
		expect(hooks).toEqual({ registers: 0, boots: 0, closes: 0 });
	}, 'unopened');
});

test('a command boot gives post-commit observers its configured budget', async () => {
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
	await liveWorkspace(async ({ boot, database }) => {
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
			const application = await boot('worker', (line) => {
				if (transport && line.includes('"message":"Queue Redis connection lost"')) {
					lost.resolve(transport.connectionMetrics());
				}
			});

			await schema(database);
			transport = application.worker;

			if (!transport) {
				throw new Error('queue:work boot did not configure its worker transport');
			}

			expect(transport.connectionMetrics()).toEqual({ outages: 0, unavailable: false });
			const running = transport.start();

			expect(await bounded(lost.promise, 'worker reports the Redis outage')).toEqual({
				outages: 1,
				unavailable: true,
			});
			expect(Object.isFrozen(transport.connectionMetrics())).toBe(true);
			expect((await application.application.stop()).successful).toBe(true);
			await running;
			expect(transport.connectionMetrics()).toEqual({ outages: 1, unavailable: true });
		} finally {
			peer.stop(true);
		}
	});
});

redisTest('two workers that cache apart never run a job without overlapping at once', async () => {
	await liveWorkspace(async ({ boot, database, prefix }) => {
		process.env.QUEUE_DRIVER = 'redis';

		const refused = Promise.withResolvers<void>();

		const finished = Promise.withResolvers<void>();

		const runs: number[] = [];

		let running = 0;

		const Exclusive = defineJob({
			name: 'queue-application.exclusive',
			maxAttempts: 50,
			backoffMs: 20,
			middleware: [withoutOverlapping('stock', 5000)],
			async handle({ id }: { id: number }) {
				expect(++running).toBe(1);
				// The first run lasts until the other worker was refused.
				await refused.promise;
				running--;

				if (runs.push(id) === 2) {
					finished.resolve();
				}
			},
		});

		const log = (line: string) => {
			if (line.includes('"message":"Queue job attempt failed"')) {
				refused.resolve();
			}
		};

		await schema(database);
		const workers = [
			await boot('worker', log, [Exclusive]),
			await boot('worker', log, [Exclusive]),
		];

		const redis = new RedisClient(process.env.REDIS_URL);

		try {
			for (const id of [1, 2]) {
				await workers[0]?.queue.dispatch(new Exclusive(), { id });
			}

			const serving = workers.map((worker) => worker.worker.start());

			await bounded(finished.promise, 'both jobs ran');
			expect(runs.toSorted()).toEqual([1, 2]);

			for (const worker of workers) {
				expect((await worker.application.stop()).successful).toBe(true);
			}

			await Promise.all(serving);
			expect(await redis.keys(`${prefix}:job-lock:*`)).toEqual([]);
		} finally {
			refused.resolve();
			redis.close();
		}
	});
});

test('live PostgreSQL queue assembly owns genuine selected failed-job operations, replay and one settled stop', async () => {
	await liveWorkspace(async ({ boot, hooks, database }) => {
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
		await schema(database);
		await app.context.invoke({ kind: 'command' }, async () => {
			expect(await DB.table(effects).count()).toBe(0);
		});
		expect(() => DB.table(effects)).toThrow('active model scope');
		const failed = await app.queueServices.recordFailure({
			jobName: RecordRunJob.jobName,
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
			await app.queue.dispatch(new RecordRunJob(), { id: 7 });
		});

		expect(replayed.id).toBe(failed.id);
		expect(await app.queueServices.listRecent()).toEqual([]);
		expect(await nativeEffects(database)).toEqual([{ id: 7 }]);
		expect(recordedRuns).toHaveLength(1);
		const selected = recordedRuns[0]?.database;

		if (!selected) {
			throw new Error('Actual job did not receive selected SQL');
		}

		await expect(
			selected.execute({ text: 'INSERT INTO queue_effects VALUES (99)', params: [] }),
		).rejects.toThrow();
		const held = await app.queueServices.recordFailure({
			jobName: RecordRunJob.jobName,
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
				jobName: RecordRunJob.jobName,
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
				app = await boot('worker');
				await schema(database);
				const actual = app.worker;

				if (!actual || !('processNext' in actual) || typeof actual.processNext !== 'function') {
					throw new Error('Original application-owned worker lacks bounded polling');
				}

				const worker = actual as QueueWorkerTransport;

				const foreign = `${prefix}:foreign:queue:default:stream`;

				await client.send('XADD', [
					foreign,
					'*',
					'payload',
					serializeQueueJobEnvelope({
						name: RecordRunJob.jobName,
						jobId: `${foreign}/${crypto.randomUUID()}`,
						payload: { id: 99 },
						attempts: 0,
					}),
				]);
				await app.queue.dispatch(new RecordRunJob(), { id: 1 });
				expect(await bounded(worker.processNext(), 'native bounded Redis job')).toBe(true);
				expect(await nativeEffects(database)).toEqual([{ id: 1 }]);
				await app.queue.dispatch(new RecordRunJob(), { id: 2, fail: true });
				expect(await bounded(worker.processNext(), 'native bounded Redis failure')).toBe(true);
				const failures = await app.queueServices.listRecent();

				expect(failures).toHaveLength(1);
				const failed = failures[0];

				if (!failed?.job_id) {
					throw new Error('Native worker did not preserve failed job identity');
				}

				expect(failed.exception).toContain('record-run failure sentinel');
				expect(failed.payload).toEqual({ id: 2, fail: true });
				expect(failed.job_id.startsWith(`${prefix}:queue:default:stream/`)).toBe(true);
				const replayer = app.queueCapabilities.failedJobs;

				if (!replayer) {
					throw new Error('Actual Streams queue lacks failed-job replay');
				}

				await app.queueServices.retry(failed.id, async (row) => {
					expect(row.job_id).toBe(failed.job_id);
					await replayer.retryFailedJob(new RecordRunJob(), { ...row, payload: { id: 2 } });
				});
				expect(await bounded(worker.processNext(), 'native recovered Redis job')).toBe(true);
				expect(await app.queueServices.listRecent()).toEqual([]);
				expect(await nativeEffects(database)).toEqual([{ id: 1 }, { id: 2 }]);
				expect(recordedRuns).toHaveLength(3);
				expect(recordedRuns[2]?.jobId).toBe(failed.job_id);

				const stream = `${prefix}:queue:default:stream`;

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
