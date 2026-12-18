import type { ExecutionEnvelope } from '@getstrata/core/contracts/application';
import { ExportAuditLogsJob } from '@getstrata/core/jobs/exportAuditLogsJob';
import { appLogger } from '@getstrata/core/logging/logger';
import { appKeyPrefix } from '@getstrata/core/runtime/appKeyPrefix';
import {
	Schedule,
	schedulerCoordination,
	type SchedulerCoordinationSettings,
} from '@getstrata/core/scheduler/schedule';

import {
	type AuthCredentialPruningOptions,
	createAuthCredentialPruner,
} from './authCredentialPruning';

interface AppScheduleOptions {
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly auditExport: (signal?: AbortSignal) => Promise<number>;
	readonly authCredentialPruning?: AuthCredentialPruningOptions;
	readonly invoke: <T>(envelope: ExecutionEnvelope, work: () => T | Promise<T>) => Promise<T>;
}

/** One schedule definition per application; actual tasks enter that owner's existing execution engine. */
export function createAppSchedule(options: AppScheduleOptions): Schedule {
	const schedule = new Schedule();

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

export type { AppScheduleOptions };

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
