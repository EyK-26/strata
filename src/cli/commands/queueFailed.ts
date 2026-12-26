import { createQueueFailedCommands } from '#cli/queueFailed';
import { environmentQuarantineOpener } from '#cli/queueQuarantine';

import { bootQueueApplication } from './queueApplication';

const { queueFailedCommand, queueFlushFailedCommand, queueRetryCommand } =
	createQueueFailedCommands(
		bootQueueApplication,
		environmentQuarantineOpener(process.env),
		process.env,
	);

export { queueFailedCommand, queueFlushFailedCommand, queueRetryCommand };
