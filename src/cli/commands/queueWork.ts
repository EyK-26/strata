import { runQueueWorkerCommand } from '@getstrata/cli/queueWorker';
import { resolveShutdownTimeoutMs } from '@getstrata/core/lifecycle/gracefulShutdown';

import { bootQueueApplication } from './queueApplication';

async function queueWorkCommand(): Promise<void> {
	const environment = Object.freeze({ ...process.env });

	await runQueueWorkerCommand({
		timeoutMs: resolveShutdownTimeoutMs(environment),
		environment,
		boot: () => bootQueueApplication(true, { environment }),
	});
}

export { queueWorkCommand };
