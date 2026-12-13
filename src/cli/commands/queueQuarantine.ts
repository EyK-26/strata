import { createQueueQuarantineCommands } from '@getstrata/cli/queueQuarantine';

const { queueQuarantinedCommand, queueForgetQuarantinedCommand, queueFlushQuarantinedCommand } =
	createQueueQuarantineCommands(process.env);

export { queueFlushQuarantinedCommand, queueForgetQuarantinedCommand, queueQuarantinedCommand };
