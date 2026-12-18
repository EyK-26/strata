import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CORE_CACHE_TOKEN, CORE_QUEUE_TOKEN } from '@getstrata/bootstrap/config';
import type { ProviderContext } from '@getstrata/bootstrap/contracts';
import { createQueueProvider } from '@getstrata/bootstrap/providers/queue';
import { registerDefaultJobs } from '@getstrata/bootstrap/queue/defaultJobs';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';
import { ConfigStore, ServiceContainer } from '@getstrata/core/contracts/container';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import { ExportAuditLogsJob } from '@getstrata/core/jobs/exportAuditLogsJob';
import { InvalidateCacheTagsJob } from '@getstrata/core/jobs/invalidateCacheTagsJob';
import type { QueueDispatcher } from '@getstrata/core/queue';
import { FAILED_JOB_SERVICE_TOKEN, type QueueServices } from '@getstrata/core/queue/createAppQueue';
import { QUEUE_JOB_REGISTRY_TOKEN } from '@getstrata/core/queue/jobRegistry';
import { createQueueHandoff } from '@getstrata/core/queue/queueHandoff';
import { createApplication, defineProvider } from '@getstrata/core/runtime/application';

import {
	APPLICATION_QUEUE_SERVICES,
	type ApplicationQueueIdentity,
	createApplicationServices,
} from '../../src/bootstrap/application/services';

/**
 * Both composition paths build the queue, its failed-job services and the audit exporter from
 * one root. Each case here once differed between them.
 */
interface Composed {
	readonly queueServices: QueueServices;
	readonly queue: QueueDispatcher;
}

type Compose = (
	env: Record<string, string | undefined>,
	options: {
		readonly invoke: PersistenceInvocation;
		readonly operations?: PersistenceInvocation;
		readonly queueIdentity?: ApplicationQueueIdentity;
	},
) => Promise<Composed>;

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
});

const compositions: Record<string, Compose> = {
	'defineApp services': async (env, { invoke, operations, queueIdentity }) => {
		const root = await mkdtemp(join(tmpdir(), 'strata-composition-'));

		cleanups.push(() => rm(root, { recursive: true, force: true }));
		const services = createApplicationServices(env, invoke, root, { operations, queueIdentity });

		let composed: Composed | undefined;

		const app = createApplication({
			services,
			providers: [
				defineProvider({
					name: 'fixture.composition',
					setup(scope) {
						registerDefaultJobs(scope.resolve(QUEUE_JOB_REGISTRY_TOKEN));
						composed = {
							queueServices: scope.resolve(APPLICATION_QUEUE_SERVICES),
							queue: scope.resolve(CORE_QUEUE_TOKEN),
						};
					},
				}),
			],
		});

		await app.start();
		cleanups.push(() => app.stop());

		if (!composed) {
			throw new Error('The application services were not composed.');
		}

		return composed;
	},
	'provider context': async (env, { invoke, operations, queueIdentity }) => {
		const container = new ServiceContainer();

		const cache = new CacheRepository(new SimpleCacheStore(new SimpleCache(10_000, 20)));

		container.set(CORE_CACHE_TOKEN, cache);
		const closers: Array<() => void | Promise<void>> = [];

		cleanups.push(async () => {
			for (const close of closers.reverse()) {
				await close();
			}

			await cache.close();
		});
		const context: ProviderContext = {
			container,
			config: new ConfigStore(),
			invoke,
			dependencies: { container, invoke },
			onCleanup: (close) => {
				closers.push(close);
			},
		};

		await createQueueProvider(env, { operations, queueIdentity }).register?.(context);

		return {
			queueServices: container.resolve(FAILED_JOB_SERVICE_TOKEN),
			queue: container.resolve(CORE_QUEUE_TOKEN),
		};
	},
};

/** Records the envelope and transaction options of each persistence call, without a database. */
function recordingInvoke() {
	const calls: Array<{ policy: unknown; signal: unknown; acquisitionSignal: unknown }> = [];

	const selected = {
		dialect: { placeholder: (index: number) => `?${index}`, nowExpression: () => 'now()' },
		execute: async () => [],
	};

	const invoke = (async (envelope, work) => {
		const { actor, signal } = envelope as { actor: { policy: string }; signal?: AbortSignal };

		return work({
			database: {
				transaction: async (
					inner: (session: typeof selected) => unknown,
					options?: { acquisitionSignal?: AbortSignal },
				) => {
					calls.push({
						policy: actor.policy,
						signal,
						acquisitionSignal: options?.acquisitionSignal,
					});

					return inner(selected);
				},
			},
		} as never);
	}) as PersistenceInvocation;

	return { calls, invoke };
}

const base = { APP_ENV: 'test', QUEUE_DRIVER: 'sync', CACHE_DRIVER: 'array' };

for (const [name, compose] of Object.entries(compositions)) {
	describe(name, () => {
		test('checks operations authority once, with one message per refusal', async () => {
			const main = recordingInvoke().invoke;

			const other = recordingInvoke().invoke;

			const rls = 'RLS application services require an isolated operations invocation.';

			const plain = 'Operations database authority is only supported by RLS applications.';

			for (const [env, operations, message] of [
				[{ TENANCY_DRIVER: 'rls' }, undefined, rls],
				[{ TENANCY_DRIVER: 'rls' }, main, rls],
				[{ TENANCY_DRIVER: 'none' }, other, plain],
				[
					{ TENANCY_DRIVER: 'none', OPERATIONS_DATABASE_URL: 'postgres://ops@db/app' },
					undefined,
					plain,
				],
			] as const) {
				await expect(compose({ ...base, ...env }, { invoke: main, operations })).rejects.toThrow(
					new TypeError(message),
				);
			}
		});

		test('audit export passes the job cancellation to its transaction', async () => {
			const { calls, invoke } = recordingInvoke();

			const { queue } = await compose(
				{ ...base, TENANCY_DRIVER: 'none', SIEM_EXPORT_URL: 'http://siem.example.test/ingest' },
				{ invoke },
			);

			await queue.dispatch(new ExportAuditLogsJob(), {});
			const exported = calls.filter((call) => call.policy === 'audit.export');

			expect(exported).toHaveLength(1);
			expect(exported[0]?.signal).toBeInstanceOf(AbortSignal);
			expect(exported[0]?.acquisitionSignal).toBe(exported[0]?.signal);
		});

		test("a handoff admits unsigned framework jobs and the application's own, and no other", async () => {
			const { invoke } = recordingInvoke();

			const handoff = createQueueHandoff({ key: new Uint8Array(32).fill(3), audience: name });

			const { queueServices } = await compose(
				{ ...base, TENANCY_DRIVER: 'none' },
				{ invoke, queueIdentity: { handoff, systemJobs: ['app.maintenance'] } },
			);

			const admit = (job: string) =>
				queueServices.admit(
					{ name: job, payload: {} },
					{ jobId: crypto.randomUUID(), signal: new AbortController().signal },
				);

			for (const job of [
				InvalidateCacheTagsJob.jobName,
				ExportAuditLogsJob.jobName,
				'app.maintenance',
			]) {
				expect(admit(job)).toEqual({ accepted: true });
			}

			expect(admit('app.unlisted')).toEqual({ quarantine: 'QUEUE_HANDOFF_INVALID' });
		});
	});
}
