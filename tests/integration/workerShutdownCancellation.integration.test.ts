import { describe, expect, test } from 'bun:test';

import { RedisClient, SQL } from 'bun';

import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { createDatabaseBindings } from '#core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { createOutboxWorkerTransport, createSqlOutboxBindings } from '#core/events/outbox/index';
import { Job, type JobContext } from '#core/queue/index';
import { serializeQueueJobEnvelope } from '#core/queue/jobEnvelope';
import { JobRegistry } from '#core/queue/jobRegistry';
import { createSystemQueueServices } from '#core/queue/queueServices';
import { createQueueWorkerTransport } from '#core/queue/queueWorkerTransport';
import { streamQueueKey } from '#core/queue/redisQueueKeys';
import { streamDeadLetterKey, streamRetryKey } from '#core/queue/redisStreamsProtocol';
import { createApplication } from '#core/runtime/application';

import { createOutboxMigration } from '../../src/core/events/outbox/migration';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';

/**
 * A stop that finds a worker's statement waiting ends clean. The outbox worker cancels it: that is
 * the stop the application asked for, and the lock is never released before the stop returns. The
 * queue worker lets an admitted job finish, so its lock is released once the stop has begun.
 */
const redisUrl = process.env.REDIS_URL?.trim() ?? '';

type Database = Parameters<Parameters<typeof withIsolatedPostgres>[0]>[0];

interface Running {
	stop(): Promise<{ successful: boolean; snapshot: { errors: readonly unknown[] } }>;
	/** Settles with the worker. */
	readonly worked: Promise<void>;
	close(): Promise<void>;
	/** The stop waits for the statement instead of cancelling it. */
	readonly graceful?: true;
}

async function lockWaiter(observer: SQL): Promise<void> {
	const deadline = Date.now() + 10_000;

	while (Date.now() < deadline) {
		const [row] = await observer.unsafe(
			"SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
		);

		if (row.n > 0) {
			return;
		}

		await Bun.sleep(5);
	}

	throw new Error('No statement waited on the lock.');
}

const workers: Record<string, (database: Database, sql: SQL) => Promise<Running>> = {
	async outbox(database, sql) {
		await createOutboxMigration('x').up(sql as never);
		let app: ReturnType<typeof createApplication>;

		const bindings = createSqlOutboxBindings({
			connection: 'main',
			tenancy: 'none',
			listeners: [{ name: 'probe', event: 'idle', async handle() {} }],
			invoke: (input, work) => createPersistenceInvocation(app, 'main')(input, work),
		});

		const worker = createOutboxWorkerTransport(bindings.token, { pollMs: 5 });

		app = createApplication({
			providers: [],
			services: [
				...bindings.services,
				...createDatabaseBindings({
					default: 'main',
					connections: { main: isolatedConnection(database) },
					preparation: [bindings.token],
				}),
			],
			transports: [worker.transport],
		});
		await app.start();
		await sql.unsafe('BEGIN');
		await sql.unsafe('LOCK TABLE strata_outbox_delivery IN ACCESS EXCLUSIVE MODE');

		return { stop: () => app.stop(), worked: worker.start(), close: async () => {} };
	},
	async queue(database, sql) {
		await sql.unsafe(
			'CREATE TABLE failed_job(id BIGSERIAL PRIMARY KEY,job_name TEXT,job_id TEXT,handoff TEXT,delivery_key TEXT UNIQUE,payload JSONB,exception TEXT,failed_at TIMESTAMPTZ DEFAULT NOW())',
		);
		await sql.unsafe('CREATE TABLE held (id INTEGER)');
		let app: ReturnType<typeof createApplication>;

		const services = createSystemQueueServices((envelope, work, options) =>
			app.run(
				envelope,
				(scope) => work({ database: scope.resolve(DATABASE_SESSION_TOKEN) }, scope.context),
				options,
			),
		);

		const registry = new JobRegistry();

		registry.register(
			'held',
			() =>
				new (class extends Job {
					async handle(_payload: unknown, context?: JobContext) {
						await context?.database?.execute({ text: 'SELECT * FROM held', params: [] });
					}
				})(),
		);
		const prefix = `shutdown-${crypto.randomUUID()}`;

		const keys: [string, string, string] = [`${prefix}:h`, `${prefix}:d`, `${prefix}:l`];

		const transport = createQueueWorkerTransport({
			redisUrl,
			registry,
			queueServices: services,
			runtime: { queueKeys: keys, visibilityMs: 1000, concurrency: 1 },
			retryPolicy: { maxAttempts: 1, backoffMs: 0 },
		});

		app = createApplication({
			providers: [],
			services: createDatabaseBindings({
				default: 'main',
				connections: { main: isolatedConnection(database) },
			}),
			transports: [transport.transport],
		});
		await app.start();
		const client = new RedisClient(redisUrl);

		await client.send('XADD', [
			streamQueueKey(keys[0]),
			'*',
			'payload',
			serializeQueueJobEnvelope({ jobId: 'held-1', name: 'held', payload: {}, attempts: 0 }),
		]);
		await sql.unsafe('BEGIN');
		await sql.unsafe('LOCK TABLE held IN ACCESS EXCLUSIVE MODE');

		return {
			stop: () => app.stop(),
			worked: transport.start(),
			graceful: true,
			async close() {
				for (const key of keys) {
					await client.del(streamQueueKey(key), streamDeadLetterKey(key), streamRetryKey(key));
				}

				client.close();
			},
		};
	},
};

describe.skipIf(!redisUrl)('worker shutdown while a statement is running', () => {
	for (const [name, start] of Object.entries(workers)) {
		test(`${name} stops clean`, () =>
			withIsolatedPostgres(async (database) => {
				const sql = new SQL({ url: database.url, max: 1 });

				const observer = new SQL({ url: database.url, max: 1 });

				try {
					const running = await start(database, sql);

					const worked = running.worked.then(
						() => 'clean',
						(error: unknown) => error,
					);

					await lockWaiter(observer);
					const stopping = running.stop();

					if (running.graceful) {
						await Bun.sleep(50);
						await sql.unsafe('ROLLBACK');
					}

					const stopped = await stopping;

					expect(stopped.snapshot.errors).toEqual([]);
					expect(stopped.successful).toBe(true);
					expect(await worked).toBe('clean');
					await running.close();

					if (!running.graceful) {
						await sql.unsafe('ROLLBACK');
					}
				} finally {
					await sql.close();
					await observer.close();
				}
			}));
	}
});
