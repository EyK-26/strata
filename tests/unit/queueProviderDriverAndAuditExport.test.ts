import { describe, expect, test } from 'bun:test';

import { CORE_CACHE_TOKEN, CORE_QUEUE_TOKEN } from '@getstrata/bootstrap/config';
import type { ProviderContext } from '@getstrata/bootstrap/contracts';
import { createQueueProvider } from '@getstrata/bootstrap/providers/queue';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';
import { ConfigStore, ServiceContainer } from '@getstrata/core/contracts/container';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import { ExportAuditLogsJob } from '@getstrata/core/jobs/exportAuditLogsJob';

/** Records which persistence route the audit exporter selects, without a database. */
function recordingInvoke() {
	const calls: Array<{ policy: unknown; route: 'transaction' | 'bypass'; sql: string }> = [];

	const selected = {
		dialect: { placeholder: (index: number) => `?${index}`, nowExpression: () => 'now()' },
		execute: async ({ text }: { text: string }) => {
			const current = calls.at(-1);

			if (current) {
				current.sql = text;
			}

			return [];
		},
	};

	const invoke = (async (envelope, work) => {
		const actor = (envelope as { actor: { policy: string } }).actor;

		return work({
			database: {
				transaction: async (inner: (session: typeof selected) => unknown) => {
					calls.push({ policy: actor.policy, route: 'transaction', sql: '' });

					return inner(selected);
				},
			},
			policy: {
				run: async (
					_database: unknown,
					scope: { kind: string },
					inner: (session: typeof selected) => unknown,
				) => {
					calls.push({ policy: actor.policy, route: scope.kind as 'bypass', sql: '' });

					return inner(selected);
				},
			},
		} as never);
	}) as PersistenceInvocation;

	return { calls, invoke };
}

async function registerQueue(env: Record<string, string | undefined>) {
	const container = new ServiceContainer();

	const cache = new CacheRepository(new SimpleCacheStore(new SimpleCache(10_000, 20)));

	container.set(CORE_CACHE_TOKEN, cache);
	const config = new ConfigStore();

	const cleanups: Array<() => void | Promise<void>> = [];

	const { calls, invoke } = recordingInvoke();

	const operations = recordingInvoke();

	const context: ProviderContext = {
		container,
		config,
		invoke,
		dependencies: { container, invoke },
		onCleanup: (cleanup) => {
			cleanups.push(cleanup);
		},
	};

	await createQueueProvider(env, {
		operations: env.TENANCY_DRIVER === 'rls' ? operations.invoke : undefined,
	}).register?.(context);

	return {
		calls,
		operationCalls: operations.calls,
		config,
		queue: container.resolve(CORE_QUEUE_TOKEN),
		async dispose() {
			for (const cleanup of cleanups.reverse()) {
				await cleanup();
			}

			await cache.close();
		},
	};
}

// Plain-http export is a development-only allowance.
const siem = { APP_ENV: 'test', SIEM_EXPORT_URL: 'http://siem.example.test/ingest' };

describe('core.queue provider', () => {
	test('an unrecognised QUEUE_DRIVER is rejected when the provider is declared', () => {
		expect(() => createQueueProvider({ QUEUE_DRIVER: 'carrier-pigeon' })).toThrow(
			'QUEUE_DRIVER="carrier-pigeon": expected one of sync, redis',
		);
	});

	test('an unset QUEUE_DRIVER publishes the sync driver in config', async () => {
		const owner = await registerQueue({});

		try {
			expect(owner.config.get<string>('queue.driver')).toBe('sync');
		} finally {
			await owner.dispose();
		}
	});

	test('audit export reads pending rows inside a system-actor database transaction', async () => {
		const owner = await registerQueue({ ...siem, QUEUE_DRIVER: 'sync' });

		try {
			await owner.queue.dispatch(new ExportAuditLogsJob(), {});
			expect(owner.calls).toHaveLength(1);
			expect(owner.calls[0]).toMatchObject({ policy: 'audit.export', route: 'transaction' });
			expect(owner.calls[0]?.sql).toContain('FROM audit_log WHERE exported_at IS NULL');
		} finally {
			await owner.dispose();
		}
	});

	test('RLS audit export uses the explicit operations transaction', async () => {
		const owner = await registerQueue({ ...siem, QUEUE_DRIVER: 'sync', TENANCY_DRIVER: 'rls' });

		try {
			await owner.queue.dispatch(new ExportAuditLogsJob(), {});
			expect(owner.calls).toEqual([]);
			expect(owner.operationCalls).toHaveLength(1);
			expect(owner.operationCalls[0]).toMatchObject({
				policy: 'audit.export',
				route: 'transaction',
			});
			expect(owner.operationCalls[0]?.sql).toContain('FROM audit_log WHERE exported_at IS NULL');
		} finally {
			await owner.dispose();
		}
	});
});

test('queue provider refuses missing or misplaced operations', async () => {
	const context = {} as ProviderContext;

	await expect(createQueueProvider({ TENANCY_DRIVER: 'rls' }).register?.(context)).rejects.toThrow(
		new TypeError('RLS application services require an isolated operations invocation.'),
	);
	await expect(
		createQueueProvider({}, { operations: recordingInvoke().invoke }).register?.(context),
	).rejects.toThrow(
		new TypeError('Operations database authority is only supported by RLS applications.'),
	);
	await expect(
		createQueueProvider({ OPERATIONS_DATABASE_URL: 'postgres://operator/db' }).register?.(context),
	).rejects.toThrow(
		new TypeError('Operations database authority is only supported by RLS applications.'),
	);
});

test('queue provider validates an explicit runtime at declaration, not the environment', () => {
	expect(() =>
		createQueueProvider(
			{ QUEUE_VISIBILITY_MS: 'not-a-number' },
			{ runtime: { visibilityMs: 30_000, queueKeys: ['high', 'default', 'low'] } },
		),
	).not.toThrow();
	expect(() =>
		createQueueProvider(
			{},
			{ runtime: { visibilityMs: 30_000, queueKeys: ['same', 'same', 'low'] } },
		),
	).toThrow(new TypeError('Queue runtime requires three distinct nonempty priority keys.'));
});
