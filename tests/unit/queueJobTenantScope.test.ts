import { describe, expect, test } from 'bun:test';

import { defineJob } from '@getstrata/bootstrap/jobs';
import { createCacheStore } from '@getstrata/core/cache/createCacheStore';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { CACHE_TOKEN, type CacheLike } from '@getstrata/core/cache/tokens';
import type { ExecutionEnvelope } from '@getstrata/core/contracts/application';
import type { ScopedPolicy } from '@getstrata/core/contracts/persistence';
import type { DatabaseSession, TransactionSession } from '@getstrata/core/database/session';
import { createMemoryThrottleStore } from '@getstrata/core/http/memoryThrottleMiddleware';
import type { ThrottleStore } from '@getstrata/core/http/throttleMiddleware';
import { Job, type JobContext } from '@getstrata/core/queue';
import {
	JOB_THROTTLE_TOKEN,
	type JobMiddleware,
	rateLimited,
	withoutOverlapping,
} from '@getstrata/core/queue/job';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import { runQueueJob } from '@getstrata/core/queue/jobRunner';
import { createQueueServices, type QueueInvocation } from '@getstrata/core/queue/queueServices';
import type { FailedJobRecord } from '@getstrata/core/queue/types';
import { currentTenant } from '@getstrata/core/tenant/tenantContext';

import { ServiceContainer } from '../../src/core/contracts/container';

const root = { name: 'root' } as unknown as DatabaseSession;

const scoped = { name: 'tenant-tx' } as unknown as TransactionSession;

function harness(
	tenant?: ExecutionEnvelope['tenant'],
	withPolicy = true,
	settle?: () => Promise<void>,
) {
	const scopes: unknown[] = [];

	const failures: unknown[] = [];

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
		resolveTenant: async (id) => ({ id, slug: `tenant-${id}` }),
		invoke,
		attemptEnvelope: () => ({
			kind: 'job',
			actor: { kind: 'system', policy: 'fixture.tenant-scope' },
			...(tenant === undefined ? {} : { tenant }),
		}),
		recoveryEnvelope: () => ({ kind: 'command', actor: { kind: 'system', policy: 'fixture' } }),
	});

	return {
		scopes,
		failures,
		failedJobs: {
			runAttempt: services.runAttempt,
			recordFailure: async (input: unknown) => {
				failures.push(input);

				return {} as FailedJobRecord;
			},
		},
	};
}

class ScopedReport extends Job<{ value: string }> {
	static override readonly jobName = 'fixture.scoped-report';
	override readonly tenantScope = 'database' as const;
	override readonly maxAttempts = 1;
	seen?: { context: JobContext; tenant: unknown };

	override async handle(_payload: { value: string }, context?: JobContext): Promise<void> {
		this.seen = { context: context as JobContext, tenant: currentTenant()?.id };
	}
}

class PlainReport extends Job<{ value: string }> {
	override readonly maxAttempts = 1;
	seen?: JobContext;

	override async handle(_payload: { value: string }, context?: JobContext): Promise<void> {
		this.seen = context;
	}
}

const withCache = (cache: CacheLike) => (services: ServiceContainer) =>
	services.set(CACHE_TOKEN, cache);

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

describe('job tenantScope = database', () => {
	test('runs the attempt in the tenant scope and exposes only the scoped transaction', async () => {
		const job = new ScopedReport();

		const { scopes, failedJobs } = harness({ id: 5 });

		await runQueueJob(envelope, failedJobs, registryWith(job));

		expect(scopes).toEqual([{ kind: 'tenant', tenantId: 5 }]);
		expect(job.seen?.context.tenantDatabase).toBe(scoped);
		expect('database' in (job.seen?.context ?? {})).toBe(false);
		expect(job.seen?.context.tenant).toEqual({ id: 5, slug: 'tenant-5' });
		expect(job.seen?.tenant).toBe(5);
	});

	test('a scoped job dispatched without a tenant fails and is recorded, not run unscoped', async () => {
		const job = new ScopedReport();

		const { scopes, failures, failedJobs } = harness();

		await expect(runQueueJob(envelope, failedJobs, registryWith(job))).rejects.toThrow(
			'Job "report" runs in its tenant\'s database scope but was dispatched without a tenant.',
		);
		expect(job.seen).toBeUndefined();
		expect(scopes).toEqual([]);
		expect(failures).toHaveLength(1);
	});

	test('a scoped job without an owned policy fails instead of running unscoped', async () => {
		const job = new ScopedReport();

		const { failedJobs } = harness({ id: 5 }, false);

		await expect(runQueueJob(envelope, failedJobs, registryWith(job))).rejects.toThrow(
			'needs an application queue',
		);
		expect(job.seen).toBeUndefined();
	});

	test('tenant jobs without tenantScope only receive the short transaction capability', async () => {
		const job = new PlainReport();

		const { scopes, failedJobs } = harness({ id: 5 });

		await runQueueJob(envelope, failedJobs, registryWith(job));

		expect(scopes).toEqual([]);
		expect(job.seen?.database).toBeUndefined();
		expect(job.seen?.policy).toBeDefined();
		expect(job.seen?.withTenantDatabase).toBeFunction();
		expect(job.seen?.tenantDatabase).toBeUndefined();
	});
});

describe('job middleware', () => {
	test('applies declared gates in the verified tenant and accounts for denied attempts through ordinary retry', async () => {
		const order: string[] = [];

		const store = createMemoryThrottleStore();

		const cache = new CacheRepository(
			createCacheStore({ driver: 'array', ttlMs: 1000, tenantScoped: false }),
		);

		const Report = defineJob({
			name: 'report',
			maxAttempts: 1,
			tenantScope: 'database',
			middleware: [
				withoutOverlapping(({ payload }) => String(payload.value), 5000),
				rateLimited({ key: 'import', maxAttempts: 1, decaySeconds: 60 }),
				async ({ context }, next) => {
					order.push('enter');
					expect(context.tenantDatabase).toBeUndefined();
					await next();
					order.push('leave');
				},
			],
			handle(_payload: { value: string }, ctx) {
				expect(ctx.tenantDatabase).toBe(scoped);
				order.push('report');
			},
		});

		const registry = registryWith(new Report(), withCache(cache), withThrottle(store));

		const one = harness({ id: 1 });

		try {
			await runQueueJob(envelope, one.failedJobs, registry);
			await expect(runQueueJob(envelope, one.failedJobs, registry)).rejects.toThrow('quota');
			expect(one.failures).toHaveLength(1);
			await runQueueJob(envelope, harness({ id: 2 }).failedJobs, registry);
			expect(order).toEqual(['enter', 'report', 'leave', 'enter', 'report', 'leave']);
		} finally {
			store.dispose();
			await cache.close();
		}
	});

	test('the overlap lock covers tenant transaction settlement after the handler returns', async () => {
		const cache = new CacheRepository(createCacheStore({ driver: 'array', ttlMs: 1000 }));

		const entered = Promise.withResolvers<void>();

		const release = Promise.withResolvers<void>();

		class Edit extends ScopedReport {
			override readonly middleware = [withoutOverlapping('settle', 5000)];
		}

		const registry = registryWith(new Edit(), withCache(cache));

		const owner = harness({ id: 1 }, true, async () => {
			entered.resolve();
			await release.promise;
		});

		const holder = runQueueJob(envelope, owner.failedJobs, registry);

		const peer = harness({ id: 1 });

		try {
			await entered.promise;
			await expect(runQueueJob(envelope, peer.failedJobs, registry)).rejects.toThrow('overlap');
			expect(peer.scopes).toHaveLength(0);
			release.resolve();
			await holder;
			await runQueueJob(envelope, peer.failedJobs, registry);
			expect(peer.scopes).toHaveLength(1);
		} finally {
			release.resolve();
			await holder;
			await cache.close();
		}
	});
	test('overlap excludes peers in one workspace even across physical retry IDs', async () => {
		const cache = new CacheRepository(
			createCacheStore({ driver: 'array', ttlMs: 1000, tenantScoped: false }),
		);

		const entered = Promise.withResolvers<void>();

		const release = Promise.withResolvers<void>();

		class Imported extends PlainReport {
			override readonly middleware = [withoutOverlapping('orders', 5000)];
			override async handle(_payload: { value: string }, context?: JobContext) {
				if (context?.tenant?.id === 1) {
					entered.resolve();
					await release.promise;
				}
			}
		}

		const registry = registryWith(new Imported(), withCache(cache));

		const holder = runQueueJob(envelope, harness({ id: 1 }).failedJobs, registry);

		await entered.promise;
		try {
			await runQueueJob(envelope, harness({ id: 2 }).failedJobs, registry);
			await expect(
				runQueueJob({ ...envelope, jobId: 'retry' }, harness({ id: 1 }).failedJobs, registry),
			).rejects.toThrow('overlap');
		} finally {
			release.resolve();
			await holder;
			await cache.close();
		}
	});

	test('two jobs that lock on one key do not block each other', async () => {
		const cache = new CacheRepository(createCacheStore({ driver: 'array', ttlMs: 1000 }));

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

		const registry = registryWith(new Held(), withCache(cache));

		registry.register('other', () => other);

		const holder = runQueueJob(envelope, harness().failedJobs, registry);

		await entered.promise;
		try {
			await runQueueJob({ ...envelope, name: 'other' }, harness().failedJobs, registry);
			expect(other.seen).toBeDefined();
		} finally {
			release.resolve();
			await holder;
			await cache.close();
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

				const one = harness();

				await expect(
					runQueueJob(envelope, one.failedJobs, registryWith(new Bad(), withThrottle(store))),
				).rejects.toThrow();
				expect(calls).toBe(index === 1 || index === 2 ? 1 : 0);
				expect(one.failures).toHaveLength(1);
			}
		} finally {
			store.dispose();
		}
	});
});
