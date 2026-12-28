import { afterEach, expect } from 'bun:test';

import { RedisClient } from 'bun';

import { defineJob } from '#bootstrap/jobs';
import { aliasService, resourceService, type ServiceDeclaration } from '#core/contracts/services';
/**
 * The contract for application services in jobs, run over every queue driver: a job's factory
 * and its `context.services` read the application container inside the attempt's workspace
 * context, and a factory whose service is missing ends as a recorded failed job.
 */
import { createServiceToken, type ServiceResolver } from '#core/contracts/token';
import { DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { Job, type JobContext, type QueueDispatcher } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';
import { createProductionQueue } from '#core/queue/queueFactory';
import { createQueueHandoff } from '#core/queue/queueHandoff';
import { createSystemQueueServices, type QueueServices } from '#core/queue/queueServices';
import { streamQueueKey } from '#core/queue/redisQueueKeys';
import { RedisStreamsWorker } from '#core/queue/redisStreamsWorker';
import { currentWorkspace } from '#core/workspace/workspaceContext';

import { ServiceContainer } from '../../src/core/contracts/container';
import { createIdentityQueue } from '../helpers/identityQueue';
import { redisTest } from '../helpers/infrastructure';
import { createQueuePersistenceFixture } from '../helpers/queuePersistence';

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
});

const drivers = ['sync', 'redis'] as const;

const SYSTEM = { kind: 'system' as const, policy: 'fixture.job-services' };

/** Reports the workspace of the context it is called in. */
const WORKSPACE_PROBE = createServiceToken<{ workspace(): number | null }>(
	'fixture.workspace-probe',
);

const MAILER = createServiceToken<{ readonly sent: string[] }>('fixture.mailer');

const MISSING = createServiceToken<object>('fixture.missing');

interface Driver {
	readonly queue: ReturnType<typeof signedQueue>;
	readonly services: QueueServices;
	/** Runs what the driver admitted; the sync driver already ran it on dispatch. */
	readonly work: () => Promise<void>;
}

async function driver(
	kind: (typeof drivers)[number],
	registry: JobRegistry,
	declarations: readonly ServiceDeclaration[] = [],
): Promise<Driver> {
	const fixture = await createQueuePersistenceFixture(declarations);

	cleanups.push(() => fixture.close());

	const handoff = createQueueHandoff({ key: new Uint8Array(32).fill(5), audience: 'job-services' });

	const services = createSystemQueueServices(fixture.invoke, {
		handoff,
		resolveWorkspace: async (id) => ({ id, slug: `workspace-${id}` }),
	});

	const signed = (queue: QueueDispatcher) => ({
		dispatch: <T extends object>(job: Job<T>, payload: T, workspace?: number) =>
			createIdentityQueue(queue, registry, handoff, {
				actor: SYSTEM,
				...(workspace === undefined ? {} : { workspace: { id: workspace } }),
			}).dispatch(job, payload),
	});

	const policy = { maxAttempts: 1, backoffMs: 0 };

	if (kind === 'sync') {
		const queue = createProductionQueue('sync', {
			failedJobs: services,
			registry,
			retryPolicy: policy,
		});

		cleanups.push(async () => queue.close());

		return { queue: signedQueue(signed(queue)), services, work: async () => {} };
	}

	const redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

	const prefix = `job-services-${crypto.randomUUID()}`;

	const keys = [`${prefix}:high`, `${prefix}:default`, `${prefix}:low`] as const;

	const queue = createProductionQueue('redis', {
		redisUrl,
		failedJobs: services,
		registry,
		runtime: { queueKeys: keys, visibilityMs: 30_000, commandTimeoutMs: 5_000 },
	});

	const worker = new RedisStreamsWorker(redisUrl, services, registry, 0, keys, policy, 30_000);

	const client = new RedisClient(redisUrl);

	cleanups.push(async () => {
		queue.close();
		worker.close();
		await client.del(...keys.map((key) => streamQueueKey(key)));
		client.close();
	});

	return {
		queue: signedQueue(signed(queue)),
		services,
		work: async () => {
			while (await worker.processNext()) {
				// Drain every admitted entry.
			}
		},
	};
}

/** Dispatch with an optional workspace through the signed handoff. */
function signedQueue(signed: {
	dispatch: <T extends object>(job: Job<T>, payload: T, workspace?: number) => Promise<void>;
}) {
	return {
		dispatch: <T extends object>(job: Job<T>, payload: T) => signed.dispatch(job, payload),
		dispatchFor: <T extends object>(workspace: number, job: Job<T>, payload: T) =>
			signed.dispatch(job, payload, workspace),
	};
}

function applicationContainer() {
	const container = new ServiceContainer();

	const mailer = { sent: [] as string[] };

	container.set(MAILER, mailer);
	container.set(WORKSPACE_PROBE, { workspace: () => currentWorkspace()?.id ?? null });

	return { container, mailer };
}

for (const kind of drivers) {
	redisTest(
		`${kind} driver: declared dependencies resolve per attempt within the verified workspace`,
		async () => {
			const registry = new JobRegistry();

			const token = createServiceToken<{ id: number }>('fixture.execution-mailer');

			const databaseAlias = createServiceToken<import('#core/database/session').DatabaseSession>(
				'fixture.unsafe-database-alias',
			);

			const seen: Array<[number, number | null, string]> = [];

			const closed: number[] = [];

			let opened = 0;

			const { queue, services, work } = await driver(kind, registry, [
				resourceService(token, {
					lifetime: 'execution',
					dependencies: [],
					create: () => ({
						name: 'fixture.execution-mailer',
						open: () => ({ ok: true, value: { id: ++opened } }),
						close: ({ id }) => {
							closed.push(id);
						},
					}),
				}),
				aliasService(databaseAlias, DATABASE_SESSION_TOKEN),
			]);

			const notify = defineJob({
				name: 'services.scoped',
				async handle({ to }: { to: string }, context, services) {
					const mailer = services.resolve(token);

					expect(currentWorkspace()?.id).toBe(context.workspace?.id);
					expect('services' in context).toBe(false);
					expect(context.database === undefined).toBe(context.workspace !== undefined);
					context.signal.throwIfAborted();
					seen.push([mailer.id, context.workspace?.id ?? null, to]);
				},
			});

			const invalid = defineJob({
				name: 'services.invalid-authority',
				handle(_payload: object, _context, services) {
					services.resolve(databaseAlias);
					throw new Error('Framework authority reached a handler.');
				},
			});

			registry.register(notify.jobName, () => new notify());
			registry.register(invalid.jobName, () => new invalid());
			await queue.dispatchFor(7, new notify(), { to: 'workspace' });
			await queue.dispatch(new notify(), { to: 'system' });
			await queue.dispatchFor(7, new invalid(), {});
			await work();

			expect(seen.map(([, workspace, to]) => [workspace, to])).toEqual([
				[7, 'workspace'],
				[null, 'system'],
			]);
			expect(seen[0]?.[0]).not.toBe(seen[1]?.[0]);
			expect(closed).toEqual(expect.arrayContaining(seen.map(([id]) => id)));
			expect((await services.listRecent()).map((record) => record.exception)).toEqual([
				expect.stringContaining('is only available as a framework capability'),
			]);
		},
	);

	redisTest(`${kind} driver: jobs resolve application services in their workspace`, async () => {
		const registry = new JobRegistry();

		const { container, mailer } = applicationContainer();

		registry.attachServices(container);

		const seen: unknown[] = [];

		class Notify extends Job<{ to: string }> {
			static override readonly jobName = 'services.notify';
			override readonly maxAttempts = 1;
			/** The workspace its factory ran in; -1 for the instance a dispatcher built. */
			readonly constructedFor: number | null;

			constructor(services?: ServiceResolver) {
				super();
				this.constructedFor = services ? services.resolve(WORKSPACE_PROBE).workspace() : -1;
			}

			override async handle(payload: { to: string }, context?: JobContext) {
				if (!context) {
					throw new Error('The queue supplies a context.');
				}

				context.services.resolve(MAILER).sent.push(payload.to);
				seen.push({
					constructedFor: this.constructedFor,
					handledFor: context.services.resolve(WORKSPACE_PROBE).workspace(),
					workspace: context.workspace?.id ?? null,
					registryView: context.services === registry.services,
					// The container holds no database session: database work stays on the context.
					session: context.services.has(DATABASE_SESSION_TOKEN),
					aborted: context.signal.aborted,
				});
			}
		}

		registry.register(Notify.jobName, (services) => new Notify(services));
		const { queue, work } = await driver(kind, registry);

		await queue.dispatchFor(7, new Notify(), { to: 'workspace' });
		await queue.dispatch(new Notify(), { to: 'system' });
		await work();

		const expected = (workspace: number | null) => ({
			constructedFor: workspace,
			handledFor: workspace,
			workspace,
			registryView: true,
			session: false,
			aborted: false,
		});

		expect(seen).toEqual([expected(7), expected(null)]);
		expect(mailer.sent).toEqual(['workspace', 'system']);
	});

	redisTest(`${kind} driver: missing required handler services fail the attempt`, async () => {
		const registry = new JobRegistry();

		registry.attachServices(applicationContainer().container);
		const calls: number[] = [];

		class SendReceipt extends Job<{ id: number }> {
			static override readonly jobName = 'services.receipt';
			override readonly maxAttempts = 1;

			override async handle({ id }: { id: number }, context: JobContext) {
				context.signal.throwIfAborted();
				context.services.resolve(MISSING);
				calls.push(id);
			}
		}

		registry.register(SendReceipt.jobName, () => new SendReceipt());
		const { queue, services, work } = await driver(kind, registry);

		await queue.dispatchFor(7, new SendReceipt(), { id: 12 });
		await work();

		expect(calls).toEqual([]);
		const failures = await services.listRecent();

		expect(failures.map((record) => [record.job_name, record.exception])).toEqual([
			['services.receipt', expect.stringContaining('Service "fixture.missing" is not registered.')],
		]);
	});

	redisTest(`${kind} driver: a factory whose service is missing is recorded`, async () => {
		const registry = new JobRegistry();

		registry.attachServices(applicationContainer().container);

		let handled = 0;

		class NeedsMissing extends Job {
			static override readonly jobName = 'services.missing';
			override readonly maxAttempts = 3;

			constructor(services?: ServiceResolver) {
				super();
				services?.resolve(MISSING);
			}

			override async handle() {
				handled++;
			}
		}

		registry.register(NeedsMissing.jobName, (services) => new NeedsMissing(services));
		const { queue, services, work } = await driver(kind, registry);

		await queue.dispatch(new NeedsMissing(), {});
		await work();

		// A construction failure is permanent: recorded once, never retried or run.
		expect(handled).toBe(0);
		const failures = await services.listRecent();

		expect(failures.map((record) => [record.job_name, record.exception])).toEqual([
			['services.missing', expect.stringContaining('Service "fixture.missing" is not registered.')],
		]);
	});
}
