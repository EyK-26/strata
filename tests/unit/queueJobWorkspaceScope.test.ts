import { describe, expect, test } from 'bun:test';

import { defineJob } from '#bootstrap/jobs';
import type { ExecutionEnvelope } from '#core/contracts/application';
import type { ScopedPolicy } from '#core/contracts/persistence';
import type { DatabaseSession, TransactionSession } from '#core/database/session';
import { createMemoryThrottleStore } from '#core/http/memoryThrottleMiddleware';
import type { ThrottleStore } from '#core/http/throttleMiddleware';
import { Job, type JobContext } from '#core/queue/index';
import { type JobMiddleware, rateLimited, withoutOverlapping } from '#core/queue/job';
import { createJobLock, type JobLock } from '#core/queue/jobLock';
import { JOB_LOCK_TOKEN, JOB_THROTTLE_TOKEN } from '#core/queue/jobMiddleware';
import { JobRegistry } from '#core/queue/jobRegistry';
import { runQueueAttempt } from '#core/queue/jobRunner';
import { DEFAULT_QUEUE_RETRY_POLICY } from '#core/queue/queueConfig';
import { createQueueServices, type QueueInvocation } from '#core/queue/queueServices';
import { currentWorkspace } from '#core/workspace/workspaceContext';

import { ServiceContainer } from '../../src/core/contracts/container';

const root = { name: 'root' } as unknown as DatabaseSession;

const scoped = { name: 'workspace-tx' } as unknown as TransactionSession;

function harness(
	workspace?: ExecutionEnvelope['workspace'],
	withPolicy = true,
	settle?: () => Promise<void>,
) {
	const scopes: unknown[] = [];

	const policy = {
		run: (selected: unknown, scope: unknown, work: (child: TransactionSession) => unknown) => {
			expect(selected).toBe(root);
			scopes.push(scope);

			return Promise.resolve(work(scoped)).finally(settle);
		},
	} as unknown as ScopedPolicy;

	const invoke: QueueInvocation = async (_envelope, work) =>
		work({ database: root, ...(withPolicy ? { policy } : {}) } as Parameters<
			Parameters<QueueInvocation>[1]
		>[0]);

	const services = createQueueServices({
		resolveWorkspace: async (id) => ({ id, slug: `workspace-${id}` }),
		invoke,
		attemptEnvelope: () => ({
			kind: 'job',
			actor: { kind: 'system', policy: 'fixture.workspace-scope' },
			...(workspace === undefined ? {} : { workspace }),
		}),
		recoveryEnvelope: () => ({ kind: 'command', actor: { kind: 'system', policy: 'fixture' } }),
	});

	return { scopes, services };
}

class ScopedReport extends Job<{ value: string }> {
	static override readonly jobName = 'fixture.scoped-report';
	override readonly workspaceScope = 'database' as const;
	override readonly maxAttempts = 1;
	seen?: { context: JobContext; workspace: unknown };

	override async handle(_payload: { value: string }, context?: JobContext): Promise<void> {
		this.seen = { context: context as JobContext, workspace: currentWorkspace()?.id };
	}
}

class PlainReport extends Job<{ value: string }> {
	override readonly maxAttempts = 1;
	seen?: JobContext;

	override async handle(_payload: { value: string }, context?: JobContext): Promise<void> {
		this.seen = context;
	}
}

const withLocks = (locks: JobLock) => (services: ServiceContainer) =>
	services.set(JOB_LOCK_TOKEN, locks);

const withThrottle = (store: ThrottleStore) => (services: ServiceContainer) =>
	services.set(JOB_THROTTLE_TOKEN, store);

function registryWith(
	job: Job<{ value: string }>,
	...bound: readonly ((s: ServiceContainer) => void)[]
) {
	const registry = new JobRegistry();

	const services = new ServiceContainer();

	for (const bind of bound) {
		bind(services);
	}

	registry.attachServices(services);
	registry.register('report', () => job);

	return registry;
}

const envelope = { name: 'report', jobId: 'report-1', attempts: 0, payload: { value: 'x' } };

/** Runs one attempt: null when it completes, otherwise the message it fails with. */
async function attempt(
	{ services }: Pick<ReturnType<typeof harness>, 'services'>,
	registry: JobRegistry,
	job = envelope,
): Promise<string | null> {
	const outcome = await runQueueAttempt(job, services, registry, {
		retryPolicy: DEFAULT_QUEUE_RETRY_POLICY,
	});

	if (outcome.kind === 'completed') {
		return null;
	}

	expect(outcome).toMatchObject({ kind: 'failed', failure: { error: expect.any(Error) } });

	return outcome.kind === 'failed' ? String(outcome.failure.error) : '';
}

describe('job workspaceScope = database', () => {
	test('runs the attempt in the workspace scope and exposes only the scoped transaction', async () => {
		const job = new ScopedReport();

		const { scopes, services } = harness({ id: 5 });

		expect(await attempt({ services }, registryWith(job))).toBeNull();

		expect(scopes).toEqual([{ kind: 'workspace', workspaceId: 5 }]);
		expect(job.seen?.context.workspaceDatabase).toBe(scoped);
		expect('database' in (job.seen?.context ?? {})).toBe(false);
		expect(job.seen?.context.workspace).toEqual({ id: 5, slug: 'workspace-5' });
		expect(job.seen?.workspace).toBe(5);
	});

	test('a scoped job dispatched without a workspace fails, not run unscoped', async () => {
		const job = new ScopedReport();

		const { scopes, services } = harness();

		expect(await attempt({ services }, registryWith(job))).toContain(
			'Job "report" runs in its workspace\'s database scope but was dispatched without a workspace.',
		);
		expect(job.seen).toBeUndefined();
		expect(scopes).toEqual([]);
	});

	test('a scoped job without an owned policy fails instead of running unscoped', async () => {
		const job = new ScopedReport();

		const { services } = harness({ id: 5 }, false);

		expect(await attempt({ services }, registryWith(job))).toContain('needs an application queue');
		expect(job.seen).toBeUndefined();
	});

	test('workspace jobs without workspaceScope only receive the short transaction capability', async () => {
		const job = new PlainReport();

		const { scopes, services } = harness({ id: 5 });

		expect(await attempt({ services }, registryWith(job))).toBeNull();

		expect(scopes).toEqual([]);
		expect(job.seen?.database).toBeUndefined();
		expect(job.seen?.policy).toBeDefined();
		expect(job.seen?.withWorkspaceDatabase).toBeFunction();
		expect(job.seen?.workspaceDatabase).toBeUndefined();
	});
});

describe('job middleware', () => {
	test('applies declared gates in the verified workspace and accounts for denied attempts through ordinary retry', async () => {
		const order: string[] = [];

		const store = createMemoryThrottleStore();

		const locks = createJobLock({ app: 'fixture' });

		const Report = defineJob({
			name: 'report',
			maxAttempts: 1,
			workspaceScope: 'database',
			middleware: [
				withoutOverlapping(({ payload }) => String(payload.value), 5000),
				rateLimited({ key: 'import', maxAttempts: 1, decaySeconds: 60 }),
				async ({ context }, next) => {
					order.push('enter');
					expect(context.workspaceDatabase).toBeUndefined();
					await next();
					order.push('leave');
				},
			],
			handle(_payload: { value: string }, ctx) {
				expect(ctx.workspaceDatabase).toBe(scoped);
				order.push('report');
			},
		});

		const registry = registryWith(new Report(), withLocks(locks), withThrottle(store));

		const one = harness({ id: 1 });

		try {
			expect(await attempt(one, registry)).toBeNull();
			expect(await attempt(one, registry)).toContain('quota');
			expect(await attempt(harness({ id: 2 }), registry)).toBeNull();
			expect(order).toEqual(['enter', 'report', 'leave', 'enter', 'report', 'leave']);
		} finally {
			store.dispose();
			locks.close();
		}
	});

	test('the overlap lock covers workspace transaction settlement after the handler returns', async () => {
		const locks = createJobLock({ app: 'fixture' });

		const entered = Promise.withResolvers<void>();

		const release = Promise.withResolvers<void>();

		class Edit extends ScopedReport {
			override readonly middleware = [withoutOverlapping('settle', 5000)];
		}

		const registry = registryWith(new Edit(), withLocks(locks));

		const owner = harness({ id: 1 }, true, async () => {
			entered.resolve();
			await release.promise;
		});

		const holder = attempt(owner, registry);

		const peer = harness({ id: 1 });

		try {
			await entered.promise;
			expect(await attempt(peer, registry)).toContain('overlap');
			expect(peer.scopes).toHaveLength(0);
			release.resolve();
			expect(await holder).toBeNull();
			expect(await attempt(peer, registry)).toBeNull();
			expect(peer.scopes).toHaveLength(1);
		} finally {
			release.resolve();
			await holder;
			locks.close();
		}
	});
	test('overlap excludes peers in one workspace even across physical retry IDs', async () => {
		const locks = createJobLock({ app: 'fixture' });

		const entered = Promise.withResolvers<void>();

		const release = Promise.withResolvers<void>();

		class Imported extends PlainReport {
			override readonly middleware = [withoutOverlapping('orders', 5000)];
			override async handle(_payload: { value: string }, context?: JobContext) {
				if (context?.workspace?.id === 1) {
					entered.resolve();
					await release.promise;
				}
			}
		}

		const registry = registryWith(new Imported(), withLocks(locks));

		const holder = attempt(harness({ id: 1 }), registry);

		await entered.promise;
		try {
			expect(await attempt(harness({ id: 2 }), registry)).toBeNull();
			expect(
				await attempt(harness({ id: 1 }), registry, { ...envelope, jobId: 'retry' }),
			).toContain('overlap');
		} finally {
			release.resolve();
			await holder;
			locks.close();
		}
	});

	test('two jobs that lock on one key do not block each other', async () => {
		const locks = createJobLock({ app: 'fixture' });

		const entered = Promise.withResolvers<void>();

		const release = Promise.withResolvers<void>();

		class Held extends PlainReport {
			override readonly middleware = [withoutOverlapping('orders', 5000)];
			override async handle() {
				entered.resolve();
				await release.promise;
			}
		}

		class Other extends PlainReport {
			override readonly middleware = [withoutOverlapping('orders', 5000)];
		}

		const other = new Other();

		const registry = registryWith(new Held(), withLocks(locks));

		registry.register('other', () => other);

		const holder = attempt(harness(), registry);

		await entered.promise;
		try {
			expect(await attempt(harness(), registry, { ...envelope, name: 'other' })).toBeNull();
			expect(other.seen).toBeDefined();
		} finally {
			release.resolve();
			await holder;
			locks.close();
		}
	});

	test('a broken middleware cannot silently drop, duplicate, or swallow failed job attempts', async () => {
		const store = createMemoryThrottleStore();

		try {
			expect(() => rateLimited({ key: '', maxAttempts: 0, decaySeconds: 60 })).toThrow();
			const bad: JobMiddleware[] = [
				async () => {},
				async (_input, next) => {
					await next();
					await next();
				},
				async (_input, next) => {
					await next().catch(() => {});
				},
				rateLimited({ key: '', maxAttempts: 2, decaySeconds: 60 }),
			];

			Reflect.set(bad, bad.length, undefined);

			for (const [index, middleware] of bad.entries()) {
				let calls = 0;

				const Bad = defineJob({
					name: 'bad',
					maxAttempts: 1,
					middleware: [middleware],
					handle() {
						calls++;

						if (index === 2) {
							throw Error('handler failure');
						}
					},
				});

				expect(await attempt(harness(), registryWith(new Bad(), withThrottle(store)))).toBeString();
				expect(calls).toBe(index === 1 || index === 2 ? 1 : 0);
			}
		} finally {
			store.dispose();
		}
	});
});
