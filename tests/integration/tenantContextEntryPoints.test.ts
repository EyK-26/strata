import { afterAll, describe, expect, test } from 'bun:test';

import { createCacheStore } from '@getstrata/core/cache/createCacheStore';
import { CacheRepository } from '@getstrata/core/cache/repository';
import type { ExecutionEnvelope } from '@getstrata/core/contracts/application';
import { currentTenant, runWithTenant } from '@getstrata/core/tenant/tenantContext';
import { runWithTenantDatabase } from '@getstrata/core/tenant/tenantDatabaseScope';

import { createPersistenceInvocation } from '../../src/bootstrap/persistenceInvocation';
import { createAppSchedule } from '../../src/bootstrap/schedule';
import { withPolicyPersistence } from '../helpers/policyPersistence';
import { createQueuePersistenceFixture } from '../helpers/queuePersistence';

const fixture = await createQueuePersistenceFixture();

const invoke = createPersistenceInvocation(fixture.application, 'test');

afterAll(async () => {
	await fixture.close();
});

const tenant = { id: 7, slug: 'seven' };

const arrayCache = () =>
	new CacheRepository(createCacheStore({ driver: 'array', ttlMs: 60_000, maxEntries: 10 }));

const systemCommand: ExecutionEnvelope = {
	kind: 'command',
	actor: { kind: 'system', policy: 'fixture.command' },
};

/**
 * Commands and scheduled tasks are application-wide work. Tenant context, and with it the
 * tenant cache partition, is entered only together with the tenant database scope.
 */
describe('tenant context in commands and scheduled tasks', () => {
	test('a system command runs outside any tenant and uses the application-wide cache', async () => {
		const cache = arrayCache();

		const observed = await invoke(systemCommand, async () => {
			await cache.put('report', 'global');

			return currentTenant();
		});

		expect(observed).toBeNull();
		expect(await cache.get('report')).toBe('global');
		expect(await runWithTenant(tenant, () => cache.get('report'))).toBeUndefined();
	});

	test('scheduled tasks run as system work outside any tenant', async () => {
		let observed: unknown = 'unset';

		const schedule = createAppSchedule({
			environment: { FEATURE_SIEM_EXPORT: 'true' },
			auditExport: async () => 0,
			invoke: (envelope, work) =>
				invoke(envelope, async () => {
					expect(envelope).toMatchObject({
						kind: 'job',
						externalId: 'fixture',
						actor: { kind: 'system', policy: 'scheduler.task' },
						metadata: { taskName: 'audit-export' },
					});
					observed = currentTenant();

					return work();
				}),
		});

		const auditTask = schedule.tasksList().find((task) => task.name === 'audit-export');

		expect(auditTask).toBeDefined();
		await auditTask?.run({
			taskName: 'audit-export',
			occurrenceId: 'fixture',
			scheduledAt: new Date(),
			signal: new AbortController().signal,
			assertOwnership: async () => {},
		});

		expect(observed).toBeNull();
	});

	test('per-tenant command work enters the tenant scope, which also partitions the cache', async () => {
		const cache = arrayCache();

		await withPolicyPersistence(
			{ unsafe: async <T>() => [] as T[] },
			async ({ database, policy }) => {
				// The envelope names the tenant, but nothing is tenant-scoped until work enters it.
				expect(currentTenant()).toBeNull();

				await runWithTenantDatabase(database, policy, tenant, async () => {
					await cache.put('report', 'tenant seven');
				});
			},
			{ envelope: { ...systemCommand, tenant: { id: tenant.id } } },
		);

		expect(await cache.get('report')).toBeUndefined();
		expect(await runWithTenant(tenant, () => cache.get('report'))).toBe('tenant seven');
	});
});
