import { runQueueWorkerCommand } from '@getstrata/cli/queueWorker';
import {
	resolveShutdownTimeoutMs,
	resolveSupervisorPid,
} from '@getstrata/core/lifecycle/gracefulShutdown';

import { bootQueueApplication } from './queueApplication';

async function queueWorkCommand(): Promise<void> {
	const environment = Object.freeze({ ...process.env });

	await runQueueWorkerCommand({
		timeoutMs: resolveShutdownTimeoutMs(environment),
		environment,
		supervisorPid: resolveSupervisorPid(environment, process.ppid),
		boot: () => bootQueueApplication(true, { environment }),
	});
}

export { queueWorkCommand };
