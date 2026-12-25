import { createQueueFailedCommands } from '../../../packages/strata-cli/src/queueFailed';
import { environmentQuarantineOpener } from '../../../packages/strata-cli/src/queueQuarantine';

import { bootQueueApplication } from './queueApplication';

const { queueFailedCommand, queueFlushFailedCommand, queueRetryCommand } =
	createQueueFailedCommands(
		bootQueueApplication,
		environmentQuarantineOpener(process.env),
		process.env,
	);

export { queueFailedCommand, queueFlushFailedCommand, queueRetryCommand };
