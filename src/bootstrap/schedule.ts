import type { ExecutionEnvelope } from '@getstrata/core/contracts/application';
import { ExportAuditLogsJob } from '@getstrata/core/jobs/exportAuditLogsJob';
import { appLogger } from '@getstrata/core/logging/logger';
import { appKeyPrefix } from '@getstrata/core/runtime/appKeyPrefix';
import { Schedule, schedulerCoordination } from '@getstrata/core/scheduler/schedule';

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
	const enabled = options.environment.FEATURE_SIEM_EXPORT === 'true';

	const schedule = new Schedule();

	const owned =
		(name: string, work: (signal: AbortSignal) => void | Promise<void>) =>
		async (context: import('@getstrata/core/scheduler/schedule').ScheduledTaskContext) =>
			options.invoke(
				{
					kind: 'job',
					externalId: context.occurrenceId,
					signal: context.signal,
					actor: { kind: 'system', policy: 'scheduler.task' },
					metadata: { taskName: name },
				},
				() => work(context.signal),
			);

	schedule.command(
		'* * * * *',
		'heartbeat',
		owned('heartbeat', () => {
			appLogger.debug('Scheduler heartbeat');
		}),
	);
	schedule.command(
		'* * * * *',
		'audit-export',
		owned('audit-export', async (signal) => {
			if (!enabled) {
				return;
			}

			try {
				await new ExportAuditLogsJob(() => options.auditExport(signal)).handle({});
			} catch (error) {
				signal.throwIfAborted();
				appLogger.error('Audit export failed.', { error });
			}
		}),
	);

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

export function createScheduleRunOptions(
	environment: Readonly<Record<string, string | undefined>>,
): import('@getstrata/core/scheduler/schedule').SchedulerRunOptions {
	return Object.freeze({
		coordination: schedulerCoordination(environment),
		redisUrl: environment.REDIS_URL?.trim() ?? '',
		namespace: `${appKeyPrefix(environment)}:schedule`,
	});
}
