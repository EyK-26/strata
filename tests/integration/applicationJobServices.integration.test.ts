/**
 * A defineApp application gives its jobs and durable listeners its own container: discovered
 * job classes and manifest factories are constructed with it, and `context.services` resolves
 * what the application's providers bound. Run on the sync driver (command boot), the Redis
 * Streams worker (worker boot) and the outbox worker (outbox-worker boot).
 */
import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Application } from '@getstrata/core/contracts/application';
import { createServiceToken, type ServiceContainerLike } from '@getstrata/core/contracts/container';
import { CORE_MAIL_TOKEN, CORE_STORAGE_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import { Job, type JobContext } from '@getstrata/core/queue';
import { streamQueueKey } from '@getstrata/core/queue/redisQueue';
import { RedisClient } from 'bun';

import {
	type ApplicationAuthServices,
	type BootMode,
	type BootOptionsFor,
	defineApp,
} from '../../src/bootstrap/application';
import { redisReachable } from '../helpers/infrastructure';
import {
	createIsolatedPostgres,
	isolatedConnection,
	type IsolatedPostgres,
} from '../helpers/isolatedPostgres';

const roots: string[] = [];

const databases: IsolatedPostgres[] = [];

const owners: Application[] = [];

afterEach(async () => {
	for (const owner of owners.splice(0)) {
		await owner.stop({ reason: 'TEST_DONE' });
	}

	for (const database of databases.splice(0)) {
		await database.drop();
	}

	for (const root of roots.splice(0)) {
		await rm(root, { recursive: true, force: true });
	}
});

/** An application service its providers bind: what jobs and listeners deliver through. */
const MAILER = createServiceToken<{ readonly sent: string[] }>('fixture.application-mailer');

function definition(root: string, database: IsolatedPostgres, sent: string[]) {
	/** Discovered as a class: each attempt constructs it with the application's services. */
	class WelcomeJob extends Job<{ to: string }> {
		static override readonly jobName = 'fixture.welcome';
		readonly mailer?: { readonly sent: string[] };

		constructor(services?: ServiceContainerLike) {
			super();
			this.mailer = services?.resolve(MAILER);
		}

		override async handle(payload: { to: string }) {
			if (!this.mailer) {
				throw new Error('The worker constructs the job with its services.');
			}

			this.mailer.sent.push(`welcome:${payload.to}`);
		}
	}

	/**
	 * Registered through a factory; resolves its services from the attempt's context, including
	 * the application's own mail and storage drivers. An unbound token fails the attempt.
	 */
	class DigestJob extends Job<{ to: string }> {
		override async handle(payload: { to: string }, context?: JobContext) {
			context?.services.resolve(CORE_MAIL_TOKEN);
			context?.services.resolve(CORE_STORAGE_TOKEN);
			context?.services.resolve(MAILER).sent.push(`digest:${payload.to}`);
		}
	}

	const app = defineApp<ApplicationAuthServices>({
		root,
		database: () => isolatedConnection(database),
		models: [],
		repositories: [],
		migrate: async () => {},
		discovery: {
			modules: [],
			listeners: [],
			jobs: [WelcomeJob, { name: 'fixture.digest', create: () => new DigestJob() }],
		},
		outbox: {
			listeners: [
				{
					name: 'fixture.signup-mail',
					event: 'fixture.signed-up',
					async handle(event, { services }) {
						services.resolve(CORE_MAIL_TOKEN);
						services.resolve(MAILER).sent.push(`listener:${JSON.stringify(event.payload)}`);
					},
				},
			],
		},
		tenancy: 'none',
		frontend: 'api',
		createContextProviders: () => [
			{
				name: 'fixture.mailer',
				register({ container }) {
					container.set(MAILER, { sent });
				},
			},
		],
		auth: {
			token: createServiceToken<ApplicationAuthServices>('fixture.job-services.auth'),
			create: () => ({
				metadata: () => ({
					authenticate: async () =>
						({ status: 'absent', user: null, credentialSource: null }) as const,
					memberships: async () => [],
					userTenantId: async () => 1,
					tenant: async () => null,
				}),
				config: {
					signatureSecret: 'fixture-secret',
					sessionCookie: { cookieName: 'fixture_session', production: false },
					passwordConfirmation: { secret: 'fixture-secret', cookieName: 'fixture', ttlSeconds: 60 },
				},
			}),
		},
	});

	return { app, WelcomeJob, DigestJob };
}

async function boot<M extends BootMode>(mode: M, environment: Record<string, string>) {
	const database = await createIsolatedPostgres('job_services');

	databases.push(database);
	const root = await mkdtemp(join(tmpdir(), 'strata-job-services-'));

	roots.push(root);
	const { withMigrationDatabase } = await import('../../src/bootstrap/databaseCommands');

	const { createOutboxMigration } = await import('@getstrata/core/events/outbox');

	await withMigrationDatabase(
		isolatedConnection(database),
		async (db) => {
			await createOutboxMigration('test', 'pgsql', { rls: false }).up(db);
			// The shape of the failed_job migrations; the Redis worker checks it before polling.
			await db.unsafe(
				'CREATE TABLE failed_job(id BIGSERIAL PRIMARY KEY,job_name VARCHAR(255) NOT NULL,job_id TEXT,handoff TEXT,delivery_key TEXT UNIQUE,payload JSONB NOT NULL,exception TEXT NOT NULL,failed_at TIMESTAMPTZ NOT NULL DEFAULT NOW())',
			);
		},
		{ environment: { MIGRATION_DATABASE_URL: database.url }, grantRuntimePrivileges: false },
	);
	const sent: string[] = [];

	const { app, WelcomeJob, DigestJob } = definition(root, database, sent);

	const options = {
		mode,
		migrate: false,
		environment: {
			APP_ENV: 'development',
			APP_URL: 'http://localhost:3000',
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
			SESSION_SECRET: 'fixture-application-secret-of-sufficient-length',
			SIGNED_URL_SECRET: 'fixture-application-signed-secret-of-sufficient-length',
			DATABASE_URL: database.url,
			...environment,
		},
		onConstructed: (constructed: Application) => {
			owners.push(constructed);

			return undefined;
		},
	} as BootOptionsFor<M>;

	return { booted: await app.bootstrapApp(options), sent, WelcomeJob, DigestJob };
}

test('sync driver: dispatched jobs run with the application services', async () => {
	const { booted, sent, WelcomeJob, DigestJob } = await boot('command', {});

	await booted.queue.dispatch(new WelcomeJob(), { to: 'ada' });
	await booted.queue.dispatch(booted.registry.track('fixture.digest', new DigestJob()), {
		to: 'ada',
	});

	expect(sent).toEqual(['welcome:ada', 'digest:ada']);
});

test.skipIf(!redisReachable)(
	'Redis Streams worker: jobs run with the application services',
	async () => {
		const prefix = `job-services-${crypto.randomUUID()}`;

		const redisUrl = process.env.REDIS_URL ?? '';

		const { booted, sent, WelcomeJob, DigestJob } = await boot('worker', {
			QUEUE_DRIVER: 'redis',
			REDIS_URL: redisUrl,
			APP_KEY_PREFIX: prefix,
		});

		const client = new RedisClient(redisUrl);

		try {
			await booted.queue.dispatch(new WelcomeJob(), { to: 'grace' });
			await booted.queue.dispatch(booted.registry.track('fixture.digest', new DigestJob()), {
				to: 'grace',
			});
			// Nothing runs on dispatch: the worker constructs and runs each job.
			expect(sent).toEqual([]);

			// One poll per admitted entry; a poll of an empty queue would wait for the next one.
			expect(await booted.worker.processNext()).toBe(true);
			expect(await booted.worker.processNext()).toBe(true);

			expect(sent).toEqual(['welcome:grace', 'digest:grace']);
		} finally {
			await client.del(
				...['high', 'default', 'low'].map((priority) =>
					streamQueueKey(`${prefix}:queue:${priority}`),
				),
			);
			client.close();
		}
	},
);

test('outbox worker: durable listeners receive the application services', async () => {
	const { booted, sent } = await boot('outbox-worker', {});

	await booted.invoke({ kind: 'command' }, ({ database }) =>
		database.transaction((tx) =>
			booted.outbox.publish(tx, 'fixture.signed-up', { to: 'lin' }, { tenantId: null }),
		),
	);

	const delivered = new Promise<void>((resolve) => {
		const check = () => (sent.length ? resolve() : setImmediate(check));

		check();
	});

	// start() polls until stop(); the listener's delivery ends the wait.
	const polling = booted.outboxWorker.start();

	await delivered;
	await booted.outboxWorker.stop();
	await polling;

	expect(sent).toEqual(['listener:{"to":"lin"}']);
});
