import { createScheduleRunCommand } from '@getstrata/cli/schedule';
import {
	resolveShutdownTimeoutMs,
	resolveSupervisorPid,
} from '@getstrata/core/lifecycle/gracefulShutdown';

import { createAppSchedule, createScheduleRunOptions } from '../../bootstrap/schedule';

import { bootQueueApplication } from './queueApplication';

async function scheduleRunCommand(
	env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<void> {
	const environment = Object.freeze({ ...env });

	let app: Awaited<ReturnType<typeof bootQueueApplication>> | undefined;

	await createScheduleRunCommand(
		async () => {
			app = await bootQueueApplication(false, { environment });
			const invoke = app.operations ?? app.context.invoke;

			return createAppSchedule({
				environment,
				// The application's own exporter: operations authority and caller cancellation.
				auditExport: app.auditExport,
				invoke: (envelope, work) => invoke(envelope, () => work()),
			});
		},
		async () => {
			const result = await app?.application.stop();

			if (result && !result.successful) {
				throw Error('Schedule application shutdown did not complete cleanly.');
			}
		},
		{
			scheduler: createScheduleRunOptions(environment),
			timeoutMs: resolveShutdownTimeoutMs(environment),
			ownerTimeoutMs: () => app?.config?.shutdownTimeoutMs,
			supervisorPid: resolveSupervisorPid(environment, process.ppid),
		},
	)();
}

export { scheduleRunCommand };
