import type { ExecutionEnvelope } from '@getstrata/core/contracts/application';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import type { DatabaseSession, TransactionSession } from '@getstrata/core/database/session';
import { ExportAuditLogsJob } from '@getstrata/core/jobs/exportAuditLogsJob';
import { appLogger } from '@getstrata/core/logging/logger';
import { appKeyPrefix } from '@getstrata/core/runtime/appKeyPrefix';
import {
	Schedule,
	type ScheduledTaskContext,
	type ScheduledTaskOptions,
	schedulerCoordination,
	type SchedulerCoordinationSettings,
} from '@getstrata/core/scheduler/schedule';
import type { TenantContext } from '@getstrata/core/tenant/tenantContext';
import { runWithTenantDatabase } from '@getstrata/core/tenant/tenantDatabaseScope';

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
	readonly configure?: readonly ((schedule: ApplicationSchedule) => void)[];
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
				let cursor = 0;

				for (;;) {
					context.signal.throwIfAborted();
					await context.assertOwnership();
					const tenants = await operations(taskEnvelope(context), ({ database }) =>
						database.execute<{ id: number; slug: string }>({
							text: "SELECT id, slug FROM tenant WHERE status = 'active' AND id > $1 ORDER BY id LIMIT 100",
							params: [cursor],
						}),
					);

					for (const row of tenants) {
						context.signal.throwIfAborted();
						await context.assertOwnership();
						const tenant = Object.freeze({ id: row.id, slug: row.slug });

						await this.invoke(taskEnvelope(context, tenant), ({ database, policy }) =>
							runWithTenantDatabase(database, policy, tenant, async (selected) => {
								context.signal.throwIfAborted();
								await run({ ...context, database: selected, tenant });
								await context.assertOwnership();
							}),
						);
						cursor = row.id;
					}

					if (tenants.length < 100) {
						return;
					}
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

	for (const configure of options.configure ?? []) {
		configure(schedule);
	}

	return schedule;
}

export type { AppScheduleOptions, ApplicationSchedule };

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
