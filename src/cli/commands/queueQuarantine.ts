import { createQueueQuarantineCommands } from '@getstrata/cli/queueQuarantine';

const { queueQuarantinedCommand, queueForgetQuarantinedCommand, queueFlushQuarantinedCommand } =
	createQueueQuarantineCommands();

export { queueFlushQuarantinedCommand, queueForgetQuarantinedCommand, queueQuarantinedCommand };
