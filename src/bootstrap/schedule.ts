import type { ExecutionEnvelope } from '#core/contracts/application';
import type { PersistenceInvocation } from '#core/contracts/persistence';
import type { DatabaseSession, TransactionSession } from '#core/database/session';
import { ExportAuditLogsJob } from '#core/jobs/exportAuditLogsJob';
import { appLogger } from '#core/logging/logger';
import { failureDiagnostics } from '#core/logging/transportErrorCodes';
import { appKeyPrefix } from '#core/runtime/appKeyPrefix';
import {
	Schedule,
	type ScheduledTaskContext,
	type ScheduledTaskOptions,
	schedulerCoordination,
	type SchedulerCoordinationSettings,
} from '#core/scheduler/schedule';
import type { TenantContext } from '#core/tenant/tenantContext';
import { runWithTenantDatabase } from '#core/tenant/tenantDatabaseScope';

import { forEachActiveWorkspace } from './activeWorkspaces';

/** How many failures the summary of a run names. */
const REPORTED_FAILURES = 10;

import {
	type AuthCredentialPruningOptions,
	createAuthCredentialPruner,
} from './authCredentialPruning';

interface AppScheduleOptions {
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly auditExport: (signal?: AbortSignal) => Promise<number>;
	readonly authCredentialPruning?: AuthCredentialPruningOptions;
	readonly invoke: PersistenceInvocation;
	readonly operations?: PersistenceInvocation;
}

function taskEnvelope(context: ScheduledTaskContext, tenant?: TenantContext): ExecutionEnvelope {
	return {
		kind: 'job',
		externalId: context.occurrenceId,
		signal: context.signal,
		actor: { kind: 'system', policy: 'scheduler.task' },
		metadata: { taskName: context.taskName },
		...(tenant ? { tenant: { id: tenant.id } } : {}),
	};
}

class ApplicationSchedule extends Schedule {
	constructor(
		private readonly invoke: PersistenceInvocation,
		private readonly operations?: PersistenceInvocation,
	) {
		super();
	}
	task(
		expression: string,
		name: string,
		run: (context: ScheduledTaskContext & { database: DatabaseSession }) => void | Promise<void>,
		options?: ScheduledTaskOptions,
	): this {
		return this.command(
			expression,
			name,
			(context) =>
				this.invoke(taskEnvelope(context), ({ database }) => run({ ...context, database })),
			options,
		);
	}

	forEachTenant(
		expression: string,
		name: string,
		run: (
			context: ScheduledTaskContext & {
				database: TransactionSession;
				tenant: Readonly<TenantContext>;
			},
		) => void | Promise<void>,
		options?: ScheduledTaskOptions,
	): this {
		const operations = this.operations;

		if (!operations) {
			throw new Error('Workspace scheduling requires an operations invocation.');
		}

		return this.command(
			expression,
			name,
			async (context) => {
				const check = async () => {
					context.signal.throwIfAborted();
					await context.assertOwnership();
				};

				const reported: { id: number; error: unknown }[] = [];

				let failed = 0;

				await forEachActiveWorkspace(operations, taskEnvelope(context), check, async (row) => {
					const tenant = Object.freeze({ id: row.id, slug: row.slug });

					try {
						await this.invoke(taskEnvelope(context, tenant), ({ database, policy }) =>
							runWithTenantDatabase(database, policy, tenant, async (selected) => {
								context.signal.throwIfAborted();
								await run({ ...context, database: selected, tenant });
								await context.assertOwnership();
							}),
						);
					} catch (error) {
						// A lost lease or an aborted signal is why it failed: nothing more is visited.
						await check();
						appLogger.error('Workspace visit failed', {
							workspaceId: row.id,
							...failureDiagnostics(error),
						});
						failed++;

						if (reported.length < REPORTED_FAILURES) {
							reported.push({ id: row.id, error });
						}
					}
				});

				if (failed) {
					const ids = reported.map(({ id }) => id).join(', ');

					throw new AggregateError(
						reported.map(({ error }) => error),
						`${failed} workspace visit(s) failed; workspace ids: ${ids}${failed > reported.length ? ', ...' : ''}.`,
					);
				}
			},
			options,
		);
	}
}

/** One schedule definition per application; actual tasks enter that owner's existing execution engine. */
export function createAppSchedule(options: AppScheduleOptions): ApplicationSchedule {
	const schedule = new ApplicationSchedule(options.invoke, options.operations);

	if (options.environment.FEATURE_SIEM_EXPORT === 'true') {
		schedule.command('* * * * *', 'audit-export', async ({ occurrenceId, signal }) =>
			options.invoke(
				{
					kind: 'job',
					externalId: occurrenceId,
					signal,
					actor: { kind: 'system', policy: 'scheduler.task' },
					metadata: { taskName: 'audit-export' },
				},
				async () => {
					try {
						await new ExportAuditLogsJob(() => options.auditExport(signal)).handle({});
					} catch (error) {
						signal.throwIfAborted();
						appLogger.error('Audit export failed.', { error });
					}
				},
			),
		);
	}

	if (options.authCredentialPruning) {
		schedule.command(
			'*/15 * * * *',
			'auth-credential-prune',
			createAuthCredentialPruner(options.authCredentialPruning),
		);
	}

	return schedule;
}

export type { ApplicationSchedule };

/**
 * The scheduler settings the environment names: coordination (SCHEDULER_COORDINATION, Redis in
 * production), the coordination Redis (REDIS_URL) and the application's namespace.
 */
export function createScheduleRunOptions(
	environment: Readonly<Record<string, string | undefined>>,
): SchedulerCoordinationSettings {
	return Object.freeze({
		coordination: schedulerCoordination(environment),
		redisUrl: environment.REDIS_URL?.trim() ?? '',
		namespace: `${appKeyPrefix(environment)}:schedule`,
	});
}
