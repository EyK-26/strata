import { appLogger } from '../logging/logger';

import { compileCronExpression, isCronDue } from './cronMatch';
import { failedTaskNames, schedulerFailures } from './failures';

const DEFAULT_SCHEDULE_RUN_EXPRESSION = '* * * * *';

const OS_CRON_JOB_TITLE = 'getstrata-schedule-run';

interface InProcessCronJob {
	readonly cron: string;
	stop(): InProcessCronJob;
	ref(): InProcessCronJob;
	unref(): InProcessCronJob;
}

type RegisterInProcessCron = (
	schedule: string,
	handler: () => void | Promise<void>,
) => InProcessCronJob;

type InstallOsCron = (
	workerScriptPath: string,
	schedule: string,
	title: string,
) => Promise<unknown>;

type RemoveOsCron = (title: string) => Promise<unknown>;

function parseScheduleExpression(expression: string, from: Date = new Date()): Date | null {
	return Bun.cron.parse(expression, from);
}

/**
 * Whether the expression is due in the minute that contains `now`, on the process time
 * zone's wall clock. Daylight-saving transitions follow `isCronDue`: a fixed-time task runs
 * once when its wall-clock time is skipped or repeated.
 */
function isScheduleExpressionDue(expression: string, now = new Date()): boolean {
	const timestamp = now.getTime();

	if (!Number.isFinite(timestamp)) {
		return false;
	}

	return isCronDue(compileCronExpression(expression), Math.floor(timestamp / 60_000) * 60_000);
}

function assertScheduleExpression(expression: string): void {
	try {
		compileCronExpression(expression);

		const next = parseScheduleExpression(expression);

		if (!(next instanceof Date) || Number.isNaN(next.getTime())) {
			throw new Error('unparsable');
		}
	} catch {
		throw new Error(`Unsupported schedule expression "${expression}".`);
	}
}

function registerInProcessScheduleRunner(
	run: () => void | Promise<void>,
	expression = DEFAULT_SCHEDULE_RUN_EXPRESSION,
	register: RegisterInProcessCron = Bun.cron,
): InProcessCronJob {
	return register(expression, async () => {
		try {
			await run();
		} catch (error) {
			// The logger hides exception text by default. Keep task identifiers separate.
			const failedTasks = failedTaskNames(error);

			appLogger.error('In-process scheduler occurrence failed', {
				...(failedTasks ? { failedTasks, diagnostics: schedulerFailures(error) } : {}),
				error,
			});
		}
	}).unref();
}

async function installOsScheduleRunner(
	workerScriptPath: string,
	expression = DEFAULT_SCHEDULE_RUN_EXPRESSION,
	title = OS_CRON_JOB_TITLE,
	install: InstallOsCron = Bun.cron,
): Promise<void> {
	await install(workerScriptPath, expression, title);
}

async function uninstallOsScheduleRunner(
	title = OS_CRON_JOB_TITLE,
	remove: RemoveOsCron = Bun.cron.remove.bind(Bun.cron),
): Promise<void> {
	await remove(title);
}

export type { InProcessCronJob, InstallOsCron, RegisterInProcessCron, RemoveOsCron };
export {
	assertScheduleExpression,
	DEFAULT_SCHEDULE_RUN_EXPRESSION,
	installOsScheduleRunner,
	isScheduleExpressionDue,
	OS_CRON_JOB_TITLE,
	parseScheduleExpression,
	registerInProcessScheduleRunner,
	uninstallOsScheduleRunner,
};
