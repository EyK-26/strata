import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import { presentError } from '#cli/presentError';
import {
	type QueueCommandApplication,
	queueFailedCommand,
	queueFlushFailedCommand,
	queueRetryCommand,
} from '#cli/queueFailed';
import { runQueueWorkerCommand } from '#cli/queueWorker';
import { LifecycleCoordinator } from '#core/lifecycle/gracefulShutdown';
import { Logger, runWithLogger } from '#core/logging/logger';
import { type FailedJobReplayer, Job } from '#core/queue/index';
import type { QueueJobEnvelope } from '#core/queue/jobEnvelope';
import { JobRegistry } from '#core/queue/jobRegistry';
import { recordQueueFailure, runQueueAttempt } from '#core/queue/jobRunner';
import { DEFAULT_QUEUE_RETRY_POLICY } from '#core/queue/queueConfig';
import type { QueueQuarantine } from '#core/queue/queueQuarantine';
import type { QueueServices } from '#core/queue/queueServices';
import type { FailedJobId, FailedJobRecord } from '#core/queue/types';

import { postgresUrlOptions } from '../../../src/core/database/postgresNative';

const jobRegistry = new JobRegistry();

import { SQL } from 'bun';

import { createQueueWorkerTransport } from '#core/queue/queueWorkerTransport';
import { createApplication } from '#core/runtime/application';

import { createIsolatedPostgres } from '../../helpers/isolatedPostgres';
import { createQueuePersistenceFixture } from '../../helpers/queuePersistence';
import { captureConsole } from '../../unit/cli/helpers';

/**
 * A replayer that admits every record through `admit`. An answer of false stands for a job that ran
 * at once and failed again.
 */
function replayer(
	admit: (job: Job, record: FailedJobRecord) => Promise<unknown>,
): FailedJobReplayer {
	return {
		async retryFailedJob(job, record) {
			return (await admit(job, record)) !== false;
		},
	};
}

/** `null` boots an application whose queue cannot replay failed jobs. */
async function failedFixture(failedJobs: FailedJobReplayer | null = replayer(async () => {})) {
	const fixture = await createQueuePersistenceFixture();

	const app: QueueCommandApplication = {
		application: fixture.application,
		config: { environment: 'local', production: false, shutdownTimeoutMs: 30_000 },
		registry: jobRegistry,
		invoke: fixture.invoke,
		queueServices: fixture.services,
		queueCapabilities: { failedJobs: failedJobs ?? undefined },
	};

	return { ...fixture, boot: async () => app };
}

function registeredJob() {
	const name = `queue-cli-${crypto.randomUUID()}`;

	jobRegistry.register(
		name,
		() =>
			new (class extends Job {
				async handle() {
					throw Error('Must not execute inline');
				}
			})(),
	);

	return name;
}

async function record(
	fixture: Awaited<ReturnType<typeof failedFixture>>,
	name = registeredJob(),
	jobId: string = crypto.randomUUID(),
) {
	return fixture.services.recordFailure({
		jobName: name,
		jobId,
		payload: { marker: 'payload' },
		exception: 'failure',
	});
}

/** Runs an attempt that ends its job and stores the failure, as every driver does. */
async function failLastAttempt(
	envelope: QueueJobEnvelope,
	services: Pick<QueueServices, 'runAttempt' | 'recordFailure'>,
	registry: JobRegistry,
): Promise<void> {
	const outcome = await runQueueAttempt(envelope, services, registry, {
		retryPolicy: DEFAULT_QUEUE_RETRY_POLICY,
	});

	if (outcome.kind !== 'failed') {
		throw new Error(`The attempt ended as ${outcome.kind}.`);
	}

	await recordQueueFailure(outcome.failure, services.recordFailure);
}

describe('queueWorkCommand', () => {
	test('published queue worker helper delegates boot and never asserts production secrets', async () => {
		const source = await Bun.file(
			join(import.meta.dir, '../../../packages/strata-framework/cli/queueWorker.ts'),
		).text();

		expect(source).toContain('await options.boot()');
		expect(source).not.toContain('assertProductionSecrets');
	});
	test('requires an explicitly configured application-owned worker', async () => {
		const fixture = await failedFixture();

		await expect(runQueueWorkerCommand({ boot: fixture.boot })).rejects.toThrow(
			'application-owned worker transport',
		);
		expect(fixture.application.state.phase).toBe('stopped');
	});
	test('awaits boot before starting a worker and propagates failed startup', async () => {
		let release!: () => void;

		const gate = new Promise<void>((resolve) => (release = resolve));

		let starts = 0;

		const application = createApplication({ providers: [] });

		await application.start();
		const output = captureConsole();

		try {
			const pending = runQueueWorkerCommand({
				boot: async () => {
					await gate;

					return {
						application,
						registry: jobRegistry,
						invoke: async () => {
							throw Error('unused');
						},
						queueServices: {} as never,
						queueCapabilities: { failedJobs: undefined },
						worker: {
							start: async () => {
								starts++;
							},
							stop: async () => {},
						},
					};
				},
			});

			await Promise.resolve();
			expect(starts).toBe(0);
			expect(output.logs).toEqual([]);
			release();
			await pending;
			expect(starts).toBe(1);
			expect(application.state.phase).toBe('stopped');
			await expect(
				runQueueWorkerCommand({
					boot: async () => {
						throw Error('provider failed');
					},
				}),
			).rejects.toThrow('provider failed');
			expect(starts).toBe(1);
		} finally {
			release();
			output.restore();
			await application.stop();
		}
	});
	test('a stop of the command ends the native worker after its job, then the application', async () => {
		const trace: string[] = [];

		const gate = Promise.withResolvers<void>();

		const runtime = createQueueWorkerTransport({
			registry: jobRegistry,
			redisUrl: 'redis://unused',
			queueServices: {} as never,
			createWorker: () => ({
				requestStop: () => void trace.push('stop'),
				async run() {
					await gate.promise;
					trace.push('settled');
				},
				close: () => void trace.push('close'),
			}),
		});

		const application = createApplication({ providers: [], transports: [runtime.transport] });

		await application.start();
		const lifecycle = new LifecycleCoordinator();

		const output = captureConsole();

		try {
			const pending = runQueueWorkerCommand({
				lifecycle,
				boot: () => ({
					application,
					registry: jobRegistry,
					invoke: async () => {
						throw Error('unused');
					},
					queueServices: {} as never,
					queueCapabilities: { failedJobs: undefined },
					worker: runtime,
				}),
			});

			await Bun.sleep(1);
			const stopping = lifecycle.shutdown('SIGTERM');

			await Bun.sleep(1);
			expect(trace).toEqual(['stop']);
			gate.resolve();
			expect((await stopping).successful).toBe(true);
			await pending;
			expect(trace.slice(0, 2)).toEqual(['stop', 'settled']);
			expect(trace.at(-1)).toBe('close');
		} finally {
			gate.resolve();
			output.restore();
			await application.stop();
		}
	});

	test('a worker whose stop rejects still ends its application', async () => {
		const application = createApplication({ providers: [] });

		await application.start();
		const lifecycle = new LifecycleCoordinator();

		const running = Promise.withResolvers<void>();

		const started = Promise.withResolvers<void>();

		const output = captureConsole();

		try {
			const pending = runQueueWorkerCommand({
				lifecycle,
				boot: () => ({
					application,
					registry: jobRegistry,
					invoke: async () => {
						throw Error('unused');
					},
					queueServices: {} as never,
					queueCapabilities: { failedJobs: undefined },
					worker: {
						start: () => {
							started.resolve();

							return running.promise;
						},
						stop: async () => {
							running.resolve();
							throw Error('stop failed');
						},
					},
				}),
			});

			await started.promise;
			expect((await lifecycle.shutdown('SIGTERM')).successful).toBe(true);
			await pending;
			expect(application.state.phase).toBe('stopped');
		} finally {
			running.resolve();
			output.restore();
			await application.stop();
		}
	});

	test('direct application shutdown stops admission, drains pending native worker work and closes once', async () => {
		const trace: string[] = [];

		let release!: () => void;

		const gate = new Promise<void>((r) => (release = r));

		const runtime = createQueueWorkerTransport({
			registry: jobRegistry,
			redisUrl: 'redis://unused',
			queueServices: {} as never,
			createWorker: () => ({
				requestStop() {
					trace.push('stop');
				},
				async run() {
					trace.push('run');
					await gate;
					trace.push('settled');
				},
				close() {
					trace.push('close');
				},
			}),
		});

		const application = createApplication({ providers: [], transports: [runtime.transport] });

		await application.start();
		const lifecycle = new LifecycleCoordinator();

		const output = captureConsole();

		try {
			const pending = runQueueWorkerCommand({
				lifecycle,
				boot: () => ({
					application,
					registry: jobRegistry,
					invoke: async () => {
						throw Error('unused');
					},
					queueServices: {} as never,
					queueCapabilities: { failedJobs: undefined },
					worker: runtime,
				}),
			});

			await Bun.sleep(1);
			const stopping = application.stop();

			await Bun.sleep(1);
			expect(trace).toEqual(['run', 'stop']);
			release();
			expect((await stopping).successful).toBe(true);
			await pending;
			expect(trace).toEqual(['run', 'stop', 'settled', 'close']);
			await application.stop();
			expect(trace.filter((x) => x === 'close')).toHaveLength(1);
		} finally {
			release();
			output.restore();
			await application.stop();
		}
	});
});
describe('queueFailedCommand', () => {
	test('prints a message when there are no failed jobs', async () => {
		const fixture = await failedFixture();

		const output = captureConsole();

		try {
			await queueFailedCommand(fixture.boot);
			expect(output.logs).toEqual(['No failed jobs.']);
		} finally {
			output.restore();
			await fixture.close();
		}
	});
	test('queue:flush-failed removes every record and prints how many', async () => {
		const fixture = await failedFixture();

		const output = captureConsole();

		try {
			await record(fixture);
			await record(fixture);
			await queueFlushFailedCommand(fixture.boot);
			expect(output.logs).toEqual(['Removed 2 failed job(s).']);
		} finally {
			output.restore();
			await fixture.close();
		}
	});
	test('lists recent failed jobs', async () => {
		const fixture = await failedFixture();

		const row = await record(fixture, 'webhooks.dispatch');

		const output = captureConsole();

		try {
			await queueFailedCommand(fixture.boot, undefined, { json: true });
			expect(JSON.parse(output.logs.join(''))).toEqual([
				{
					id: String(row.id),
					job: 'webhooks.dispatch',
					failedAt: row.failed_at.toISOString(),
					jobId: row.job_id,
					reason: 'See worker diagnostics',
				},
			]);
		} finally {
			output.restore();
			await fixture.close();
		}
	});

	test('lets a local operator inspect one ordinary handler error while worker logs stay redacted', async () => {
		const fixture = await failedFixture();

		const registry = new JobRegistry();

		const reason = 'send-order-confirmation needs a tenant worker context.';

		const jobId = 'order-confirmation-id';

		const name = 'send-order-confirmation';

		const workerLogs: string[] = [];

		const logger = new Logger('queue-test', {
			sink: {
				write: (line) => {
					workerLogs.push(line);
				},
			},
		});

		const output = captureConsole();

		class Confirmation extends Job {
			async handle() {
				throw new Error(`${reason}\nprivate-second-line`);
			}
		}

		try {
			registry.register(name, () => new Confirmation());
			await runWithLogger(logger, () =>
				failLastAttempt(
					{ name, jobId, payload: { marker: 'private-payload' }, attempts: 2 },
					fixture.services,
					registry,
				),
			);
			expect(workerLogs).toHaveLength(1);
			expect(JSON.parse(workerLogs[0] ?? '')).toMatchObject({
				jobId,
				jobName: name,
				errorName: 'Error',
				codes: [],
				message: 'Queue job failed',
				failedJobId: (await fixture.services.listRecent())[0]?.id,
			});
			expect(workerLogs.join('\n')).not.toContain(reason);
			expect(workerLogs.join('\n')).not.toContain('private-payload');

			const [row] = await fixture.services.listRecent();

			await record(fixture, 'other-job');
			await queueFailedCommand(fixture.boot, String(row?.id));
			expect(output.logs).toEqual([
				`#${row?.id} ${name} failed at ${row?.failed_at.toISOString()} [${jobId}] Job handler failed`,
				'The failure message can hold personal data:',
				`Error: ${reason}`,
			]);
		} finally {
			output.restore();
			await fixture.close();
		}
	});
});
describe('queueRetryCommand', () => {
	test('replays through the failed-job capability and refuses a queue without one', async () => {
		let replayed = 0;

		const supported = await failedFixture(
			replayer(async (_job, record) => {
				expect(record.payload).toEqual({ marker: 'payload' });
				expect(record.job_id).toBe('stored-identity');
				replayed++;
			}),
		);

		const supportedRow = await record(supported, registeredJob(), 'stored-identity');

		try {
			await queueRetryCommand(String(supportedRow.id), supported.boot, undefined);
			expect(replayed).toBe(1);
		} finally {
			await supported.application.stop();
		}
		const refused = await failedFixture(null);

		const refusedRow = await record(refused, registeredJob(), 'stored-identity');

		let reads = 0;

		const refusedBoot = async () => ({
			...(await refused.boot()),
			queueServices: {
				...refused.services,
				retry: async (id: FailedJobId, admit: Parameters<typeof refused.services.retry>[1]) => {
					reads++;

					return refused.services.retry(id, admit);
				},
			},
		});

		await expect(queueRetryCommand(String(refusedRow.id), refusedBoot, undefined)).rejects.toThrow(
			`queue:retry cannot replay failed job #${refusedRow.id}: the configured queue does not replay failed jobs. Bind its replayer to CORE_FAILED_JOB_REPLAYER_TOKEN, or use the framework queue (QUEUE_DRIVER=sync or redis).`,
		);
		// Refused before the row is read: the record stays as it was, and the owner is stopped.
		expect(reads).toBe(0);
		expect(refused.application.state.phase).toBe('stopped');
	});
	test('all replays every record in batches, keeps those that fail and says how many', async () => {
		const replayed: string[] = [];

		const fixture = await failedFixture(
			replayer(async (_job, row) => {
				replayed.push(row.job_id);

				// A job that fails again in a worker is recorded anew: this run leaves it.
				if (row.job_id === 'job-1') {
					await record(fixture, registeredJob(), 'recorded-meanwhile');
				}

				if (row.job_id === 'job-7') {
					throw new Error('the queue refused it');
				}

				return row.job_id !== 'job-9';
			}),
		);

		const name = registeredJob();

		const output = captureConsole();

		try {
			for (let index = 1; index <= 150; index++) {
				await record(fixture, index === 3 ? 'unknown-job' : name, `job-${index}`);
			}

			// Stopping would drop the database that the assertions read.
			const boot = async () => ({
				...(await fixture.boot()),
				application: { stop: async () => ({ successful: true }) } as never,
			});

			await expect(queueRetryCommand('all', boot, undefined)).rejects.toThrow(
				'3 failed job(s) could not be retried and are still recorded.',
			);
			expect(replayed).toHaveLength(149);
			expect(output.logs.at(-1)).toBe('Enqueued 147 failed job(s); 3 failed.');
			expect(output.logs.join('\n')).toContain('Unknown job "unknown-job".');
			expect(output.logs.join('\n')).toContain('the queue refused it');
			expect(output.logs.join('\n')).toContain('failed again.');
			expect((await fixture.services.listRecent()).map((row) => row.job_id).sort()).toEqual([
				'job-3',
				'job-7',
				'job-9',
				'recorded-meanwhile',
			]);
		} finally {
			output.restore();
			await fixture.close();
		}
	});

	test('a retry whose record cannot be deleted says that the job is queued, and all stops there', async () => {
		let replayed = 0;

		const fixture = await failedFixture(
			replayer(async () => {
				replayed++;
			}),
		);

		const output = captureConsole();

		try {
			const first = await record(fixture);

			await record(fixture);
			await fixture.run(async (db) => {
				await db.execute({
					text: `CREATE FUNCTION keep_failed_job() RETURNS trigger LANGUAGE plpgsql
AS $$ BEGIN RAISE insufficient_privilege USING MESSAGE = 'permission denied for table failed_job'; END $$`,
					params: [],
				});
				await db.execute({
					text: 'CREATE TRIGGER keep BEFORE DELETE ON failed_job EXECUTE FUNCTION keep_failed_job()',
					params: [],
				});
			});

			// Stopping would drop the database that the assertions read.
			const boot = async () => ({
				...(await fixture.boot()),
				application: { stop: async () => ({ successful: true }) } as never,
			});

			const refused = await queueRetryCommand('all', boot, undefined).then(
				() => undefined,
				(error: Error) => error,
			);

			// What the command line prints: which job, and the table and login to grant.
			const printed = presentError(refused, { command: 'queue:retry', env: {} });

			expect(printed).toContain(
				`Failed job #${first.id} was queued, but its record could not be deleted.`,
			);
			expect(printed).toContain('permission denied for table failed_job (SQLSTATE 42501)');
			expect(replayed).toBe(1);
			expect(output.logs).toEqual(['Enqueued 1 failed job(s); 0 failed.']);
			expect(await fixture.services.listRecent()).toHaveLength(2);
			await expect(queueRetryCommand(String(first.id), boot, undefined)).rejects.toThrow(
				`Failed job #${first.id} was queued, but its record could not be deleted.`,
			);
		} finally {
			output.restore();
			await fixture.close();
		}
	});

	test('all with nothing recorded succeeds', async () => {
		const fixture = await failedFixture();

		const output = captureConsole();

		try {
			await queueRetryCommand('all', fixture.boot, undefined);
			expect(output.logs).toEqual(['Enqueued 0 failed job(s); 0 failed.']);
		} finally {
			output.restore();
			await fixture.close();
		}
	});

	test('checks the queue quarantine before replaying a Streams delivery, and closes it', async () => {
		let replayed = 0;

		const fixture = await failedFixture(
			replayer(async () => {
				replayed++;
			}),
		);

		const plain = await record(fixture, registeredJob(), 'plain-identity');

		const delivered = await fixture.services.recordFailure({
			jobName: registeredJob(),
			jobId: 'streams-identity',
			deliveryKey: 'a'.repeat(64),
			payload: {},
			exception: 'failure',
		});

		const checks: string[] = [];

		let closed = 0;

		const unused = async (): Promise<never> => {
			throw Error('queue:retry only checks the quarantine');
		};

		const quarantine =
			(holding: (key: string) => Promise<string | null>) => (): QueueQuarantine => ({
				list: unused,
				forget: unused,
				flush: unused,
				recoverStorageUnavailable: unused,
				holding: async (key) => {
					checks.push(key);

					return holding(key);
				},
				close: () => {
					closed++;
				},
			});

		// Every command stops the application it booted; this one stays up for the next command.
		const boot = async () =>
			({
				...(await fixture.boot()),
				application: { stop: async () => ({ successful: true }) },
			}) as unknown as QueueCommandApplication;

		const output = captureConsole();

		try {
			// A row no Streams worker wrote needs no quarantine, so none is opened.
			await queueRetryCommand(
				String(plain.id),
				boot,
				quarantine(async () => {
					throw Error('must not be checked');
				}),
			);
			expect([replayed, checks.length, closed]).toEqual([1, 0, 0]);

			await expect(queueRetryCommand(String(delivered.id), boot, undefined)).rejects.toThrow(
				`Failed job #${delivered.id} came from a Redis Streams delivery; queue:retry needs the queue quarantine to check it before replaying.`,
			);
			await expect(
				queueRetryCommand(
					String(delivered.id),
					boot,
					quarantine(async () => {
						throw Error('Redis unavailable');
					}),
				),
			).rejects.toThrow('Redis unavailable');
			await expect(
				queueRetryCommand(
					String(delivered.id),
					boot,
					quarantine(async () => 'default:9-0'),
				),
			).rejects.toThrow(
				`Failed job #${delivered.id} is still held in queue quarantine as default:9-0. Run queue:recover-quarantined --force to finish its recovery, then retry it.`,
			);
			expect([replayed, closed]).toEqual([1, 2]);
			expect(await fixture.services.listRecent()).toHaveLength(1);

			await queueRetryCommand(
				String(delivered.id),
				boot,
				quarantine(async () => null),
			);
			expect([replayed, closed]).toEqual([2, 3]);
			expect(checks).toEqual(Array(3).fill('a'.repeat(64)));
			expect(await fixture.services.listRecent()).toEqual([]);
		} finally {
			output.restore();
			await fixture.close();
		}
	});
	test('requires a failed job id', async () => {
		await expect(
			queueRetryCommand(
				undefined,
				async () => {
					throw Error('must not boot');
				},
				undefined,
			),
		).rejects.toThrow('positive integer');
	});
	test('admits a failed job through the configured queue before closing application ownership', async () => {
		let dispatched = 0;

		const fixture = await failedFixture(
			replayer(async (_job, record) => {
				expect(record.payload).toEqual({ marker: 'payload' });
				expect(await fixture.services.listRecent()).toHaveLength(1);
				dispatched++;
			}),
		);

		const row = await record(fixture);

		const output = captureConsole();

		try {
			await queueRetryCommand(String(row.id), fixture.boot, undefined);
			expect(dispatched).toBe(1);
			expect(output.logs).toEqual([`Enqueued failed job #${row.id}.`]);
			expect(fixture.application.state.phase).toBe('stopped');
		} finally {
			output.restore();
			await fixture.close();
		}
	});
	test('a job recorded because the worker did not know it runs once that job is deployed', async () => {
		const replayed: Array<{ job: Job; payload: unknown; id: string }> = [];

		const fixture = await failedFixture(
			replayer(async (job, record) => {
				replayed.push({ job, payload: record.payload, id: record.job_id ?? '' });
			}),
		);

		const name = `queue-cli-later-${crypto.randomUUID()}`;

		const output = captureConsole();

		try {
			// A worker running the previous deployment receives a job it does not have yet.
			await failLastAttempt(
				{ name, payload: { marker: 'payload' }, jobId: 'later-fixture', attempts: 0 },
				fixture.services,
				jobRegistry,
			);

			const [row] = await fixture.services.listRecent();

			expect(row).toMatchObject({
				job_name: name,
				job_id: 'later-fixture',
				payload: { marker: 'payload' },
			});

			class Later extends Job {
				async handle() {}
			}

			jobRegistry.register(name, () => new Later());
			await queueRetryCommand(String(row?.id), fixture.boot, undefined);

			expect(replayed).toHaveLength(1);
			expect(replayed[0]?.job).toBeInstanceOf(Later);
			expect(replayed[0]?.payload).toEqual({ marker: 'payload' });
			expect(replayed[0]?.id).toBe('later-fixture');
			expect(output.logs).toEqual([`Enqueued failed job #${row?.id}.`]);
		} finally {
			output.restore();
			await fixture.close();
		}
	});
	test('rejects invalid IDs before booting infrastructure', async () => {
		let booted = 0;

		for (const id of ['0', '-1', '1.5', 'abc', 'Infinity']) {
			await expect(
				queueRetryCommand(
					id,
					async () => {
						booted++;
						throw Error('must not boot');
					},
					undefined,
				),
			).rejects.toThrow('positive integer');
		}

		expect(booted).toBe(0);
	});
	test('dispatch rejection retains recovery state and closes the owned application', async () => {
		const fixture = await failedFixture(
			replayer(async () => {
				throw Error('Redis unavailable');
			}),
		);

		const row = await record(fixture);

		const boot = async () => ({
			...(await fixture.boot()),
			queueServices: {
				...fixture.services,
				retry: async (id: FailedJobId, admit: Parameters<typeof fixture.services.retry>[1]) => {
					try {
						return await fixture.services.retry(id, admit);
					} finally {
						expect(await fixture.services.listRecent()).toHaveLength(1);
					}
				},
			},
		});

		await expect(queueRetryCommand(String(row.id), boot, undefined)).rejects.toThrow(
			'Redis unavailable',
		);
		expect(fixture.application.state.phase).toBe('stopped');
	});
	test('booted applications dispatch through their configured queue and stop that same owner', async () => {
		let admitted = 0;

		const fixture = await failedFixture(
			replayer(async () => {
				admitted++;
			}),
		);

		const row = await record(fixture);

		const output = captureConsole();

		try {
			await queueRetryCommand(String(row.id), fixture.boot, undefined);
			expect(admitted).toBe(1);
			expect(fixture.application.state.phase).toBe('stopped');
		} finally {
			output.restore();
			await fixture.close();
		}
	});
	test('rejects unknown job names and retains the record before stopping', async () => {
		const fixture = await failedFixture();

		const row = await record(fixture, 'unknown-queue-job');

		const boot = async () => ({
			...(await fixture.boot()),
			queueServices: {
				...fixture.services,
				retry: async (id: FailedJobId, admit: Parameters<typeof fixture.services.retry>[1]) => {
					try {
						return await fixture.services.retry(id, admit);
					} finally {
						expect(await fixture.services.listRecent()).toHaveLength(1);
					}
				},
			},
		});

		await expect(queueRetryCommand(String(row.id), boot, undefined)).rejects.toThrow('Unknown job');
	});
});
test('reports how many failed jobs were removed', async () => {
	const fixture = await failedFixture();

	await record(fixture);
	await record(fixture);
	const output = captureConsole();

	try {
		await queueFlushFailedCommand(fixture.boot);
		expect(output.logs).toEqual(['Removed 2 failed job(s).']);
	} finally {
		output.restore();
		await fixture.close();
	}
});

test('the worker transport reports its owned worker connection metrics as detached snapshots', async () => {
	let observed = { outages: 2, unavailable: true };

	const adapter = (metrics: boolean) => () => ({
		requestStop() {},
		async run() {},
		close() {},
		...(metrics ? { connectionMetrics: () => observed } : {}),
	});

	for (const metrics of [true, false]) {
		const worker = createQueueWorkerTransport({
			registry: jobRegistry,
			redisUrl: 'redis://unused',
			queueServices: {} as never,
			createWorker: adapter(metrics),
		});

		// Nothing to report before the application acquires the worker.
		expect(worker.connectionMetrics()).toBeUndefined();
		const application = createApplication({ providers: [], transports: [worker.transport] });

		await application.start();
		try {
			if (!metrics) {
				expect(worker.connectionMetrics()).toBeUndefined();
				continue;
			}

			const snapshot = worker.connectionMetrics();

			expect(snapshot).toEqual({ outages: 2, unavailable: true });
			expect(snapshot).not.toBe(observed);
			expect(Object.isFrozen(snapshot)).toBe(true);
			observed = { outages: 3, unavailable: false };
			expect(snapshot).toEqual({ outages: 2, unavailable: true });
			expect(worker.connectionMetrics()).toEqual({ outages: 3, unavailable: false });
		} finally {
			await application.stop();
		}
	}
});

test('application-owned bounded polling retains its actual work through shutdown', async () => {
	const trace: string[] = [];

	let release!: () => void;

	const gate = new Promise<void>((resolve) => (release = resolve));

	const worker = createQueueWorkerTransport({
		registry: jobRegistry,
		redisUrl: 'redis://unused',
		queueServices: {} as never,
		createWorker: () => ({
			requestStop() {
				trace.push('stop');
			},
			async run() {
				throw Error('Must use bounded poll');
			},
			async processNext() {
				trace.push('poll');
				await gate;
				trace.push('settled');

				return true;
			},
			close() {
				trace.push('close');
			},
		}),
	});

	const application = createApplication({ providers: [], transports: [worker.transport] });

	await application.start();
	try {
		const polling = worker.processNext();

		await Promise.resolve();
		await expect(worker.processNext()).rejects.toThrow('bounded admission');
		await expect(worker.start()).rejects.toThrow('not available for admission');
		const stopping = application.stop();

		await Bun.sleep(1);
		expect(trace).toEqual(['poll', 'stop']);
		await expect(worker.processNext()).rejects.toThrow('bounded admission');
		release();
		expect(await polling).toBe(true);
		expect((await stopping).successful).toBe(true);
		expect(trace).toEqual(['poll', 'stop', 'settled', 'close']);
	} finally {
		release();
		await application.stop();
	}
});

test('queue worker factory failure retains unknown acquisition and never fabricates cleanup of an unreturned native handle', async () => {
	const persistence = await createQueuePersistenceFixture();

	const failure = new Error('native worker factory failed after acquiring a handle');

	const nativeDatabase = await createIsolatedPostgres('b5_factory');

	const seed = new SQL({ ...postgresUrlOptions(nativeDatabase.url), max: 1 });

	await seed.unsafe('CREATE TABLE factory_owned (id INTEGER PRIMARY KEY)');
	await seed.unsafe('INSERT INTO factory_owned VALUES (19)');
	await seed.close();
	let native: SQL | undefined;

	let factories = 0;

	let operatorCloses = 0;

	const worker = createQueueWorkerTransport({
		registry: jobRegistry,
		redisUrl: 'redis://unused',
		queueServices: persistence.services,
		createWorker: () => {
			factories++;
			native = new SQL({ ...postgresUrlOptions(nativeDatabase.url), max: 1 });
			throw failure;
		},
	});

	const application = createApplication({ providers: [], transports: [worker.transport] });

	try {
		await expect(worker.start()).rejects.toThrow('not available for admission');
		expect(factories).toBe(0);
		await expect(application.start()).rejects.toThrow();
		expect(factories).toBe(1);
		const stopped = await application.stop();

		expect(stopped.successful).toBe(false);
		expect(stopped.snapshot.retainedResources).toEqual(['queue.worker']);
		expect(stopped.snapshot.errors.some((entry) => entry.error === failure)).toBe(true);
		await expect(worker.processNext()).rejects.toThrow('bounded admission');
		expect(await native?.unsafe('SELECT id::int AS id FROM factory_owned')).toEqual([{ id: 19 }]);
		expect(await application.stop()).toBe(stopped);
	} finally {
		await application.stop();

		// Explicit operator recovery does not turn the original unknown acquisition into clean shutdown.
		if (native) {
			await native.close();
			operatorCloses++;
		}

		expect((await persistence.application.stop()).successful).toBe(true);
		await nativeDatabase.drop();
	}
	expect(operatorCloses).toBe(1);
});

test('queue transport denies bounded polling without adapter capability and closes once without admitting a run', async () => {
	const persistence = await createQueuePersistenceFixture();

	let constructions = 0;

	let runs = 0;

	let stops = 0;

	let closes = 0;

	const worker = createQueueWorkerTransport({
		registry: jobRegistry,
		redisUrl: 'redis://unused',
		queueServices: persistence.services,
		createWorker: () => {
			constructions++;

			return {
				requestStop() {
					stops++;
				},
				async run() {
					runs++;
				},
				close() {
					closes++;
				},
			};
		},
	});

	const application = createApplication({ providers: [], transports: [worker.transport] });

	try {
		await expect(worker.start()).rejects.toThrow('not available for admission');
		await expect(worker.processNext()).rejects.toThrow('bounded admission');
		expect(constructions).toBe(0);
		await application.start();
		expect(constructions).toBe(1);
		await expect(worker.processNext()).rejects.toThrow('does not support bounded polling');
		expect(runs).toBe(0);
		const result = await application.stop();

		expect(result.successful).toBe(true);
		expect(result.snapshot.retainedResources).toEqual([]);
		await expect(worker.start()).rejects.toThrow('not available for admission');
		await expect(worker.processNext()).rejects.toThrow('bounded admission');
		expect({ constructions, runs, stops, closes }).toEqual({
			constructions: 1,
			runs: 0,
			stops: 1,
			closes: 1,
		});
		await application.stop();
		expect(closes).toBe(1);
	} finally {
		await application.stop();
		expect((await persistence.application.stop()).successful).toBe(true);
	}
});

test('queue transport captures its registry source before application setup', async () => {
	const fixture = await createQueuePersistenceFixture();

	const first = new JobRegistry();

	const foreign = new JobRegistry();

	let selected: JobRegistry | undefined;

	const options = {
		redisUrl: 'redis://unused',
		registry: first,
		queueServices: fixture.services,
		createWorker(_url: string, _services: unknown, registry: JobRegistry) {
			selected = registry;

			return { requestStop() {}, async run() {}, close() {} };
		},
	};

	const transport = createQueueWorkerTransport(options);

	options.registry = foreign;
	const application = createApplication({ providers: [], transports: [transport.transport] });

	try {
		await application.start();
		expect(selected).toBe(first);
	} finally {
		expect((await application.stop()).successful).toBe(true);
		expect((await fixture.close()).successful).toBe(true);
	}
});

test('owned queue transport settles failed polls and runs before closing its one worker', async () => {
	const fixture = await createQueuePersistenceFixture();

	const pollFailure = new Error('owned poll failure');

	const runFailure = new Error('owned run failure');

	let closes = 0;

	const transport = createQueueWorkerTransport({
		redisUrl: 'redis://unused',
		registry: new JobRegistry(),
		queueServices: fixture.services,
		createWorker: () => ({
			requestStop() {},
			async processNext() {
				throw pollFailure;
			},
			async run() {
				throw runFailure;
			},
			close() {
				closes++;
			},
		}),
	});

	const application = createApplication({ providers: [], transports: [transport.transport] });

	try {
		await application.start();
		await expect(transport.processNext()).rejects.toBe(pollFailure);
		await expect(transport.start()).rejects.toBe(runFailure);
		expect((await application.stop()).successful).toBe(true);
		expect(closes).toBe(1);
		await expect(transport.processNext()).rejects.toThrow('bounded admission');
		await expect(transport.start()).rejects.toBe(runFailure);
		expect(closes).toBe(1);
	} finally {
		await application.stop();
		expect((await fixture.close()).successful).toBe(true);
	}
});
