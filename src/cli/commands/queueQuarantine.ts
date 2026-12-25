import { createQueueQuarantineCommands } from '../../../packages/strata-cli/src/queueQuarantine';

import { bootQueueApplication } from './queueApplication';

const {
	queueQuarantinedCommand,
	queueForgetQuarantinedCommand,
	queueFlushQuarantinedCommand,
	queueRecoverQuarantinedCommand,
} = createQueueQuarantineCommands(process.env, bootQueueApplication);

export {
	queueFlushQuarantinedCommand,
	queueForgetQuarantinedCommand,
	queueQuarantinedCommand,
	queueRecoverQuarantinedCommand,
};
