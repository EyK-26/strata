import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';

import { SQL } from 'bun';

import type { QueueCommandApplication } from '#cli/queueFailed';
import { resolveQueueMetricsListener, runQueueWorkerCommand } from '#cli/queueWorker';
import { createFrameworkSchemaMigration } from '#core/database/migrations/runner';
import { JobRegistry } from '#core/queue/jobRegistry';
import { streamQueueKey } from '#core/queue/redisQueueKeys';
import { createApplication } from '#core/runtime/application';

import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { redisTest } from '../../helpers/infrastructure';
import { createIsolatedPostgres, type IsolatedPostgres } from '../../helpers/isolatedPostgres';
import { createQueueApplicationRoot } from '../../helpers/queueApplication';
import { captureConsole } from '../../unit/cli/helpers';

const token = 'queue-metrics-token-0123456789-0123456789';

const cli = join(import.meta.dir, '../../../packages/strata-framework/cli/cli.ts');

/** Upper bound only: each wait ends as soon as its condition holds. */
const DEADLINE_MS = 20_000;

/**
 * Runs `queue:work` over an application whose worker polls until released, so the listener can
 * be scraped while the worker runs.
 */
async function withWorker(
	environment: Record<string, string>,
	connectionMetrics: () => { outages: number; unavailable: boolean } | undefined,
	run: (metrics: URL) => Promise<void>,
	appKeyPrefix?: string,
) {
	const application = createApplication({ providers: [] });

	await application.start();
	const released = Promise.withResolvers<void>();

	const polling = Promise.withResolvers<void>();

	const output = captureConsole();

	let worker: Promise<void> | undefined;

	try {
		worker = runQueueWorkerCommand({
			environment,
			boot: () =>
				({
					application,
					config: { appKeyPrefix },
					registry: new JobRegistry(),
					queueCapabilities: { failedJobs: undefined },
					worker: {
						start: () => {
							polling.resolve();

							return released.promise;
						},
						connectionMetrics,
						stop: async () => {},
					},
				}) as unknown as QueueCommandApplication,
		});
		await Promise.race([polling.promise, worker]);
		const line = output.logs.find((entry) => entry.startsWith('[queue:work] Serving metrics at '));

		if (!line) {
			throw new Error(`No metrics listener in ${JSON.stringify(output.logs)}`);
		}

		const metrics = new URL(line.slice('[queue:work] Serving metrics at '.length));

		expect(metrics.hostname).toBe('127.0.0.1');
		await run(metrics);
		released.resolve();
		await worker;
		// The listener closes with the worker.
		await expect(fetch(metrics)).rejects.toThrow();
	} finally {
		released.resolve();
		await worker?.catch(() => {});
		output.restore();
		await application.stop();
	}
}

describe('queue:work metrics listener', () => {
	test('serves the worker metrics to the token, and 401 without it in production', async () => {
		await withWorker(
			{ APP_ENV: 'production', METRICS_TOKEN: token, QUEUE_METRICS_PORT: '0' },
			() => ({ outages: 2, unavailable: false }),
			async (metrics) => {
				const scraped = await fetch(metrics, { headers: { authorization: `Bearer ${token}` } });

				expect(scraped.status).toBe(200);
				expect(scraped.headers.get('content-type')).toBe(
					'text/plain; version=0.0.4; charset=utf-8',
				);
				const text = await scraped.text();

				expect(text).toContain('strata_queue_worker_redis_outages_total 2\n');
				expect(text).toContain('strata_queue_worker_redis_unavailable 0\n');

				for (const headers of [{}, { authorization: 'Bearer wrong-token' }] as Record<
					string,
					string
				>[]) {
					const refused = await fetch(metrics, { headers });

					expect(refused.status).toBe(401);
					expect(refused.headers.get('www-authenticate')).toBe('Bearer');
					expect(await refused.text()).not.toContain('strata_');
				}

				const authorization = { authorization: `Bearer ${token}` };

				// Liveness needs no token.
				const live = await fetch(new URL('/live', metrics));

				expect(await live.text()).toBe('ok');
				expect((await fetch(new URL('/live', metrics), { method: 'HEAD' })).status).toBe(200);

				expect((await fetch(new URL('/other', metrics), { headers: authorization })).status).toBe(
					404,
				);
				expect((await fetch(metrics, { method: 'POST', headers: authorization })).status).toBe(404);
			},
		);
	});

	redisTest('reads queue depth under the key prefix of the booted application', async () => {
		const prefix = `queue-metrics-${crypto.randomUUID()}`;

		const redisUrl = process.env.REDIS_URL ?? '';

		const redis = new Bun.RedisClient(redisUrl);

		const stream = streamQueueKey(`${prefix}:queue:high`);

		try {
			await redis.send('XADD', [stream, '*', 'job', 'waiting']);
			await withWorker(
				{ APP_ENV: 'local', QUEUE_METRICS_PORT: '0', REDIS_URL: redisUrl },
				() => undefined,
				async (metrics) => {
					const text = await (await fetch(metrics)).text();

					expect(text).toContain('strata_queue_unfinished_jobs{priority="high"} 1\n');
				},
				prefix,
			);
		} finally {
			await redis.del(stream);
			redis.close();
		}
	});

	test('outside production without a token it serves as the HTTP application does', async () => {
		await withWorker(
			{ APP_ENV: 'local', QUEUE_METRICS_PORT: '0' },
			() => undefined,
			async (metrics) => {
				const scraped = await fetch(metrics);

				expect(scraped.status).toBe(200);
				// Before the application acquires its worker there is nothing to report.
				expect(await scraped.text()).not.toContain('strata_queue_worker');
			},
		);
	});

	test('is disabled by default', async () => {
		const serve = spyOn(Bun, 'serve');

		const output = captureConsole();

		const application = createApplication({ providers: [] });

		try {
			await application.start();
			await runQueueWorkerCommand({
				environment: { APP_ENV: 'production', METRICS_TOKEN: token, QUEUE_METRICS_PORT: ' ' },
				boot: () =>
					({
						application,
						worker: { start: async () => {}, stop: async () => {} },
					}) as unknown as QueueCommandApplication,
			});
			expect(serve).not.toHaveBeenCalled();
			expect(output.logs.join('\n')).not.toContain('metrics');
			expect(resolveQueueMetricsListener({})).toBeUndefined();
		} finally {
			serve.mockRestore();
			output.restore();
			await application.stop();
		}
	});

	test('refuses an invalid listener before booting anything', async () => {
		let boots = 0;

		const boot = () => {
			boots++;
			throw new Error('must not boot');
		};

		for (const port of ['65536', '-1', 'abc', '80.5', '0x50']) {
			await expect(
				runQueueWorkerCommand({
					environment: { APP_ENV: 'local', QUEUE_METRICS_PORT: port },
					boot,
				}),
			).rejects.toThrow(`QUEUE_METRICS_PORT=${JSON.stringify(port)}: expected an integer`);
		}

		await expect(
			runQueueWorkerCommand({
				environment: { QUEUE_METRICS_PORT: '9464', QUEUE_METRICS_HOST: 'evil host/path' },
				boot,
			}),
		).rejects.toThrow('QUEUE_METRICS_HOST must be a host name or IP address.');
		await expect(
			runQueueWorkerCommand({
				environment: { APP_ENV: 'production', QUEUE_METRICS_PORT: '9464', METRICS_TOKEN: ' ' },
				boot,
			}),
		).rejects.toThrow('QUEUE_METRICS_PORT requires METRICS_TOKEN in production.');
		expect(boots).toBe(0);
	});

	test('binds where QUEUE_METRICS_HOST says, loopback by default', () => {
		const base = { APP_ENV: 'local', QUEUE_METRICS_PORT: '9464', APP_KEY_PREFIX: 'metrics-test' };

		expect(resolveQueueMetricsListener(base)).toMatchObject({
			hostname: '127.0.0.1',
			port: 9464,
			production: false,
		});
		expect(resolveQueueMetricsListener({ ...base, QUEUE_METRICS_HOST: '0.0.0.0' })?.hostname).toBe(
			'0.0.0.0',
		);
		expect(resolveQueueMetricsListener({ ...base, QUEUE_METRICS_HOST: '[::1]' })?.hostname).toBe(
			'::1',
		);
		expect(
			resolveQueueMetricsListener({ ...base, REDIS_URL: ' redis://cache:6379 ' }),
		).toMatchObject({ redisUrl: 'redis://cache:6379', queueKeys: expect.any(Array) });
	});

	test('a listener that cannot bind stops the worker and its application', async () => {
		const taken = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') });

		const application = createApplication({ providers: [] });

		const output = captureConsole();

		let started = 0;

		try {
			await application.start();
			await expect(
				runQueueWorkerCommand({
					environment: { APP_ENV: 'local', QUEUE_METRICS_PORT: String(taken.port) },
					boot: () =>
						({
							application,
							worker: {
								start: async () => {
									started++;
								},
								stop: async () => {},
							},
						}) as unknown as QueueCommandApplication,
				}),
			).rejects.toThrow();
			expect(started).toBe(0);
			expect(application.state.phase).toBe('stopped');
		} finally {
			output.restore();
			await taken.stop(true);
			await application.stop();
		}
	});
});

/** Reads a child's stdout until a line matches, bounded by the deadline. */
async function lineMatching(
	stream: ReadableStream<Uint8Array>,
	pattern: RegExp,
	seen: string[],
): Promise<RegExpMatchArray> {
	const reader = stream.getReader();

	const decoder = new TextDecoder();

	let buffer = '';

	const deadline = Date.now() + DEADLINE_MS;

	let timer: ReturnType<typeof setTimeout> | undefined;

	const expired = new Promise<{ value: undefined; done: true }>((resolve) => {
		timer = setTimeout(() => resolve({ value: undefined, done: true }), DEADLINE_MS);
	});

	try {
		while (Date.now() < deadline) {
			const { value, done } = await Promise.race([reader.read(), expired]);

			if (done) {
				break;
			}

			buffer += decoder.decode(value, { stream: true });
			const lines = buffer.split('\n');

			buffer = lines.pop() ?? '';

			for (const line of lines) {
				seen.push(line);
				const match = line.match(pattern);

				if (match) {
					return match;
				}
			}
		}
	} finally {
		clearTimeout(timer);
		reader.releaseLock();
	}

	throw new Error(`No line matching ${pattern} in ${JSON.stringify(seen)}`);
}

describe('queue:work as the CLI runs it', () => {
	let application: Awaited<ReturnType<typeof createQueueApplicationRoot>>;

	let database: IsolatedPostgres;

	beforeAll(async () => {
		application = await createQueueApplicationRoot();
		database = await createIsolatedPostgres('queue_metrics');

		// A worker checks its failed-job storage before it takes a job.
		const sql = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await createFrameworkSchemaMigration('0001_framework').up(sql);
		} finally {
			await sql.close();
		}
	});
	afterAll(async () => {
		await database.drop();
		await application.remove();
	});

	const environment = () => ({
		...process.env,
		APP_ENV: 'test',
		APP_DATABASE_URL: database.url,
		DATABASE_URL: database.url,
		QUEUE_DRIVER: 'redis',
		METRICS_TOKEN: token,
		APP_KEY_PREFIX: `queue-metrics-${crypto.randomUUID()}`,
	});

	redisTest(
		'a running worker is scraped with the token',
		async () => {
			const child = Bun.spawn([process.execPath, cli, 'queue:work'], {
				cwd: application.root,
				env: { ...environment(), QUEUE_METRICS_PORT: '0' },
				stdout: 'pipe',
				stderr: 'pipe',
			});

			const seen: string[] = [];

			try {
				const [, url] = await lineMatching(
					child.stdout,
					/^\[queue:work\] Serving metrics at (\S+)$/,
					seen,
				);

				const metrics = new URL(url ?? '');

				const scraped = await fetch(metrics, { headers: { authorization: `Bearer ${token}` } });

				expect(scraped.status).toBe(200);
				const text = await scraped.text();

				expect(text).toContain('strata_queue_worker_redis_outages_total 0\n');
				expect(text).toContain('strata_queue_worker_redis_unavailable 0\n');
				expect(text).toContain('strata_queue_collector_success 1\n');
				expect((await fetch(metrics)).status).toBe(401);
				child.kill('SIGTERM');
				expect(await child.exited).toBe(0);
			} finally {
				child.kill('SIGKILL');
			}
		},
		60_000,
	);

	redisTest(
		'an invalid port fails the command before it boots',
		async () => {
			const child = Bun.spawn([process.execPath, cli, 'queue:work'], {
				cwd: application.root,
				env: { ...environment(), QUEUE_METRICS_PORT: '65536' },
				stdout: 'pipe',
				stderr: 'pipe',
				timeout: DEADLINE_MS,
				killSignal: 'SIGKILL',
			});

			const [exit, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);

			expect(exit).toBe(1);
			expect(stderr).toContain('QUEUE_METRICS_PORT');
			expect(stdout).not.toContain('[queue:work]');
		},
		60_000,
	);
});
