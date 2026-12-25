import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CORE_QUEUE_TOKEN } from '@getstrata/bootstrap/config';
import { createPersistenceInvocation } from '@getstrata/bootstrap/persistenceInvocation';
import { registerDefaultJobs } from '@getstrata/bootstrap/queue/defaultJobs';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { ExportAuditLogsJob } from '@getstrata/core/jobs/exportAuditLogsJob';
import { InvalidateCacheTagsJob } from '@getstrata/core/jobs/invalidateCacheTagsJob';
import type { QueueDispatcher } from '@getstrata/core/queue';
import type { QueueServices } from '@getstrata/core/queue/createAppQueue';
import { QUEUE_JOB_REGISTRY_TOKEN } from '@getstrata/core/queue/jobRegistry';
import { createQueueHandoff } from '@getstrata/core/queue/queueHandoff';
import { createApplication, defineProvider } from '@getstrata/core/runtime/application';

import {
	APPLICATION_QUEUE_SERVICES,
	type ApplicationQueueIdentity,
	createApplicationServices,
} from '../../src/bootstrap/application/services';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

/**
 * `defineApplication`'s services build the queue, its failed-job services and the audit exporter from
 * one root. Each case here once differed between composition paths.
 */
interface Composed {
	readonly queueServices: QueueServices;
	readonly queue: QueueDispatcher;
}

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
});

async function compose(
	env: Record<string, string | undefined>,
	{
		invoke,
		operations,
		queueIdentity,
	}: {
		readonly invoke: PersistenceInvocation;
		readonly operations?: PersistenceInvocation;
		readonly queueIdentity?: ApplicationQueueIdentity;
	},
): Promise<Composed> {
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
}

/** Records the envelope and transaction options of each persistence call, without a database. */
function recordingInvoke() {
	const calls: Array<{
		policy: unknown;
		signal: unknown;
		acquisitionSignal: unknown;
		sql: string[];
	}> = [];

	const selected = {
		dialect: { placeholder: (index: number) => `?${index}`, nowExpression: () => 'now()' },
		execute: async ({ text }: { text: string }) => {
			calls.at(-1)?.sql.push(text);

			return [];
		},
	};

	const invoke: PersistenceInvocation = async (envelope, work, options) => {
		// A job selects a genuine owned session. Only the audit SQL boundary is recorded.
		if (envelope.kind === 'job') {
			const owner = createApplication({
				providers: [],
				services: createDatabaseBindings({
					default: 'main',
					connections: { main: UNOPENED_POSTGRES },
				}),
			});

			await owner.start();
			try {
				return await createPersistenceInvocation(owner, 'main')(envelope, work, options);
			} finally {
				await owner.stop();
			}
		}

		const { actor, signal } = envelope;

		if (actor?.kind !== 'system') {
			throw new Error('Expected a system command.');
		}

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
						sql: [],
					});

					return inner(selected);
				},
			},
		} as never);
	};

	return { calls, invoke };
}

const base = { APP_ENV: 'test', QUEUE_DRIVER: 'sync', CACHE_DRIVER: 'array' };

const name = 'defineApplication services';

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

	test('audit export reads pending rows in a system transaction with the job cancellation', async () => {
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
		expect(exported[0]?.sql.join('\n')).toContain('FROM audit_log WHERE exported_at IS NULL');
	});

	test('RLS audit export uses the explicit operations transaction', async () => {
		const main = recordingInvoke();

		const operations = recordingInvoke();

		const { queue } = await compose(
			{ ...base, TENANCY_DRIVER: 'rls', SIEM_EXPORT_URL: 'http://siem.example.test/ingest' },
			{ invoke: main.invoke, operations: operations.invoke },
		);

		await queue.dispatch(new ExportAuditLogsJob(), {});
		expect(main.calls.filter((call) => call.policy === 'audit.export')).toEqual([]);
		const exported = operations.calls.filter((call) => call.policy === 'audit.export');

		expect(exported).toHaveLength(1);
		expect(exported[0]?.sql.join('\n')).toContain('FROM audit_log WHERE exported_at IS NULL');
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
