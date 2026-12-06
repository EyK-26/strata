import { describe, expect, test } from 'bun:test';

import { createCacheStore } from '@getstrata/core/cache/createCacheStore';
import { CacheRepository } from '@getstrata/core/cache/repository';
import type { ExecutionEnvelope } from '@getstrata/core/contracts/application';
import type { ScopedPolicy } from '@getstrata/core/contracts/persistence';
import type { TransactionSession } from '@getstrata/core/database/session';
import type { JobContext } from '@getstrata/core/queue';
import { createQueueServices, type QueueInvocation } from '@getstrata/core/queue/queueServices';
import { currentTenant, runWithTenant } from '@getstrata/core/tenant/tenantContext';
import { runWithTenantDatabase } from '@getstrata/core/tenant/tenantDatabaseScope';

const invoke: QueueInvocation = async (_envelope, work) =>
	work({ database: {} as Parameters<Parameters<QueueInvocation>[1]>[0]['database'] });

const services = (tenant?: ExecutionEnvelope['tenant']) =>
	createQueueServices({
		invoke,
		attemptEnvelope: () => ({
			kind: 'job',
			actor: { kind: 'system', policy: 'fixture.tenant-job' },
			...(tenant === undefined ? {} : { tenant }),
		}),
		recoveryEnvelope: () => ({
			kind: 'command',
			actor: { kind: 'system', policy: 'fixture.recovery' },
		}),
	});

const context = { jobId: 'job-1', attempt: 1 } as JobContext;

const job = { name: 'fixture.tenant-job', payload: {} };

describe('queue job tenant context', () => {
	test('a job with a verified tenant runs inside that tenant', async () => {
		let observed: unknown;

		await services({ id: 5, slug: 'five' }).runAttempt(job, context, async () => {
			observed = currentTenant();
		});

		expect(observed).toEqual({ id: 5, slug: 'five' });
	});

	test('a job without a tenant keeps the ambient context of an inline (sync) dispatch', async () => {
		let observed: unknown = 'unset';

		await runWithTenant({ id: 9, slug: 'nine' }, () =>
			services().runAttempt(job, context, async () => {
				observed = currentTenant();
			}),
		);

		expect(observed).toEqual({ id: 9, slug: 'nine' });
	});

	test('tenant-signed jobs write to their tenant cache partition', async () => {
		const cache = new CacheRepository(
			createCacheStore({ driver: 'array', ttlMs: 60_000, maxEntries: 10 }),
		);

		await services({ id: 5, slug: 'five' }).runAttempt(job, context, () =>
			cache.put('report', 'tenant five'),
		);

		expect(await cache.get('report')).toBeUndefined();
		expect(await runWithTenant({ id: 5, slug: 'five' }, () => cache.get('report'))).toBe(
			'tenant five',
		);
	});

	test('the job sees its verified tenant and can enter its database scope without a cast', async () => {
		const scopes: unknown[] = [];

		const policy = {
			run: (_selected: unknown, scope: unknown, work: (child: TransactionSession) => unknown) => {
				scopes.push(scope);

				return Promise.resolve(work({} as TransactionSession));
			},
		} as unknown as ScopedPolicy;

		let inScope: unknown;

		// A dispatcher may attach only the id; the job still gets a typed, usable tenant.
		await services({ id: 5 }).runAttempt(job, context, async (jobContext) => {
			expect(jobContext.tenant).toEqual({ id: 5 });
			const { database, tenant } = jobContext;

			if (!database || !tenant) {
				throw new Error('database and tenant expected');
			}

			await runWithTenantDatabase(database, policy, tenant, async () => {
				inScope = currentTenant()?.id;
			});
		});

		expect(scopes).toEqual([{ kind: 'tenant', tenantId: 5 }]);
		expect(inScope).toBe(5);
	});

	test('a job without a tenant gets no tenant in its context', async () => {
		let observed: unknown = 'unset';

		await services().runAttempt(job, context, async (jobContext) => {
			observed = jobContext.tenant;
		});

		expect(observed).toBeUndefined();
	});

	test('rejects a tenant without a positive integer id', async () => {
		for (const tenant of [{ id: 0 }, { id: '5' }, { slug: 'x' }]) {
			await expect(
				services(tenant as unknown as ExecutionEnvelope['tenant']).runAttempt(
					job,
					context,
					async () => {},
				),
			).rejects.toThrow('Queue job tenant requires a positive integer id.');
		}
	});
});
