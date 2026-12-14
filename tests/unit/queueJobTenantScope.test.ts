import { describe, expect, test } from 'bun:test';

import type { ExecutionEnvelope } from '@getstrata/core/contracts/application';
import type { ScopedPolicy } from '@getstrata/core/contracts/persistence';
import type { DatabaseSession, TransactionSession } from '@getstrata/core/database/session';
import { Job, type JobContext, type Queue, SyncQueue } from '@getstrata/core/queue';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import { runQueueJob } from '@getstrata/core/queue/jobRunner';
import { createQueueServices, type QueueInvocation } from '@getstrata/core/queue/queueServices';
import type { FailedJobRecord } from '@getstrata/core/queue/types';
import { currentTenant } from '@getstrata/core/tenant/tenantContext';

const root = { name: 'root' } as unknown as DatabaseSession;

const scoped = { name: 'tenant-tx' } as unknown as TransactionSession;

function harness(tenant?: ExecutionEnvelope['tenant'], withPolicy = true) {
	const scopes: unknown[] = [];

	const failures: unknown[] = [];

	const policy = {
		run: (selected: unknown, scope: unknown, work: (child: TransactionSession) => unknown) => {
			expect(selected).toBe(root);
			scopes.push(scope);

			return Promise.resolve(work(scoped));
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

function registryWith(job: Job<{ value: string }>) {
	const registry = new JobRegistry();

	registry.register('report', () => job);

	return registry;
}

const envelope = { name: 'report', payload: { value: 'x' } };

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

	test('bare queues refuse scoped jobs instead of running them without a scope', async () => {
		for (const queue of [new SyncQueue()] as Queue[]) {
			const job = new ScopedReport();

			await expect(queue.dispatch(job, { value: 'x' })).rejects.toThrow(
				'A job with tenantScope requires an application queue.',
			);
			expect(job.seen).toBeUndefined();
			await queue.close?.();
		}
	});
});
