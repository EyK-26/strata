import {
	resolveShutdownTimeoutMs,
	resolveSupervisorPid,
} from '@getstrata/core/lifecycle/gracefulShutdown';

import { createScheduleRunCommand } from '../../../packages/strata-cli/src/schedule';
import { createAppSchedule, createScheduleRunOptions } from '../../bootstrap/schedule';

import { bootQueueApplication } from './queueApplication';

async function scheduleRunCommand(
	env: Readonly<Record<string, string | undefined>> = process.env,
	listOnly = false,
): Promise<void> {
	const environment = Object.freeze({ ...env });

	let app: Awaited<ReturnType<typeof bootQueueApplication>> | undefined;

	await createScheduleRunCommand(
		async () => {
			app = await bootQueueApplication(false, { environment });

			return createAppSchedule({
				environment,
				// The application's own exporter: operations authority and caller cancellation.
				auditExport: app.auditExport,
				invoke: app.context.invoke,
				operations: app.operations,
			});
		},
		async () => {
			const result = await app?.application.stop();

			if (result && !result.successful) {
				throw Error('Schedule application shutdown did not complete cleanly.');
			}
		},
		{
			listOnly,
			scheduler: createScheduleRunOptions(environment),
			timeoutMs: resolveShutdownTimeoutMs(environment),
			ownerTimeoutMs: () => app?.config?.shutdownTimeoutMs,
			supervisorPid: resolveSupervisorPid(environment, process.ppid),
		},
	)();
}

export { scheduleRunCommand };
