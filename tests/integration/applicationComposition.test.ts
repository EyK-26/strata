import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { QUEUE_TOKEN } from '#bootstrap/config';
import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { registerDefaultJobs } from '#bootstrap/queue/defaultJobs';
import { createAppSchedule } from '#bootstrap/schedule';
import type { PersistenceInvocation } from '#core/contracts/persistence';
import { createDatabaseBindings } from '#core/database/bindings';
import { InvalidateCacheTagsJob } from '#core/jobs/invalidateCacheTagsJob';
import type { QueueDispatcher } from '#core/queue/index';
import { QUEUE_JOB_REGISTRY_TOKEN } from '#core/queue/jobRegistry';
import type { QueueServices } from '#core/queue/queueServices';
import { createApplication } from '#core/runtime/application';

import {
	APPLICATION_AUDIT_EXPORT,
	APPLICATION_QUEUE_SERVICES,
} from '../../src/bootstrap/application/services';
import { applicationServices } from '../helpers/applicationServices';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

/**
 * `defineApplication`'s services build the queue, its failed-job services and the audit exporter from
 * one root. Each case here once differed between composition paths.
 */
interface Composed {
	readonly queueServices: QueueServices;
	readonly queue: QueueDispatcher;
	readonly auditExport: (signal?: AbortSignal) => Promise<number>;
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
		workspaces = false,
		operations,
	}: {
		readonly invoke: PersistenceInvocation;
		readonly workspaces?: boolean;
		readonly operations?: PersistenceInvocation;
	},
): Promise<Composed> {
	const root = await mkdtemp(join(tmpdir(), 'strata-composition-'));

	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const services = applicationServices(env, invoke, root, { workspaces, operations });

	let composed: Composed | undefined;

	const app = createApplication({
		services,
		providers: [
			{
				name: 'fixture.composition',
				setup(scope) {
					registerDefaultJobs(scope.resolve(QUEUE_JOB_REGISTRY_TOKEN));
					composed = {
						queueServices: scope.resolve(APPLICATION_QUEUE_SERVICES),
						queue: scope.resolve(QUEUE_TOKEN),
						auditExport: scope.resolve(APPLICATION_AUDIT_EXPORT),
					};
				},
			},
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
					main: UNOPENED_POSTGRES,
				}),
			});

			await owner.start();
			try {
				return await createPersistenceInvocation(owner)(envelope, work, options);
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

/** Runs the `audit-export` task of the schedule over the composed exporter. */
async function runAuditExportTask(
	auditExport: Composed['auditExport'],
	invoke: PersistenceInvocation,
	operations?: PersistenceInvocation,
): Promise<void> {
	const task = createAppSchedule({
		environment: { FEATURE_SIEM_EXPORT: 'true' },
		auditExport,
		invoke,
		operations,
	})
		.tasksList()
		.find(({ name }) => name === 'audit-export');

	await task?.run({
		taskName: 'audit-export',
		occurrenceId: 'audit-composition',
		scheduledAt: new Date(0),
		signal: new AbortController().signal,
		assertOwnership: async () => {},
	});
}

const base = { APP_ENV: 'test', QUEUE_DRIVER: 'sync', CACHE_DRIVER: 'array' };

const name = 'defineApplication services';

describe(name, () => {
	test('checks operations authority once, with one message per refusal', async () => {
		const main = recordingInvoke().invoke;

		const other = recordingInvoke().invoke;

		const rls = 'An application with workspaces requires an isolated operations invocation.';

		const plain =
			'Operations database authority is only supported in an application with workspaces.';

		for (const [workspaces, env, operations, message] of [
			[true, {}, undefined, rls],
			[true, {}, main, rls],
			[false, {}, other, plain],
			[false, { OPERATIONS_DATABASE_URL: 'postgres://ops@db/app' }, undefined, plain],
		] as const) {
			await expect(
				compose({ ...base, ...env }, { invoke: main, workspaces, operations }),
			).rejects.toThrow(new TypeError(message));
		}
	});

	test('audit export reads pending rows in a system transaction with the task cancellation', async () => {
		const { calls, invoke } = recordingInvoke();

		const { auditExport } = await compose(
			{ ...base, SIEM_EXPORT_URL: 'http://siem.example.test/ingest' },
			{ invoke },
		);

		await runAuditExportTask(auditExport, invoke);
		const exported = calls.filter((call) => call.policy === 'audit.export');

		expect(exported).toHaveLength(1);
		expect(exported[0]?.signal).toBeInstanceOf(AbortSignal);
		expect(exported[0]?.acquisitionSignal).toBe(exported[0]?.signal);
		expect(exported[0]?.sql.join('\n')).toContain('FROM audit_log WHERE exported_at IS NULL');
	});

	test('audit export with workspaces uses the explicit operations transaction', async () => {
		const main = recordingInvoke();

		const operations = recordingInvoke();

		const { auditExport } = await compose(
			{ ...base, SIEM_EXPORT_URL: 'http://siem.example.test/ingest' },
			{ invoke: main.invoke, workspaces: true, operations: operations.invoke },
		);

		await runAuditExportTask(auditExport, main.invoke, operations.invoke);
		expect(main.calls.filter((call) => call.policy === 'audit.export')).toEqual([]);
		const exported = operations.calls.filter((call) => call.policy === 'audit.export');

		expect(exported).toHaveLength(1);
		expect(exported[0]?.sql.join('\n')).toContain('FROM audit_log WHERE exported_at IS NULL');
	});

	test('with workspaces only the framework jobs are admitted unsigned', async () => {
		const { invoke } = recordingInvoke();

		const { queueServices } = await compose(
			{ ...base },
			{ invoke, workspaces: true, operations: recordingInvoke().invoke },
		);

		const admit = (job: string) =>
			queueServices.admit(
				{ name: job, payload: {} },
				{ jobId: crypto.randomUUID(), signal: new AbortController().signal },
			);

		expect(admit(InvalidateCacheTagsJob.jobName)).toEqual({ accepted: true });

		expect(admit('app.unlisted')).toEqual({ quarantine: 'QUEUE_HANDOFF_INVALID' });
	});
});
