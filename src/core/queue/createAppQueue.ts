import { FAILED_JOB_SERVICE_TOKEN } from '@getstrata/core/contracts/serviceTokens';

import {
	createFailedJobService,
	createProductionQueue,
	createQueueServices,
	createQueueWorker,
	createSystemQueueServices,
	createTrackedJob,
	type QueueServices,
} from './publicQueue';
import { resolveQueueConfig } from './queueConfig';

export type { QueueHandoff, QueueIdentity } from '@getstrata/core/queue/queueHandoff';
export { createIdentityQueue, createQueueHandoff } from '@getstrata/core/queue/queueHandoff';
export type {
	QueueInvocation,
	QueueInvocationConfig,
	QueueServices,
	QueueTenantResolver,
	SystemQueueServicesOptions,
} from './queueServices';
export {
	createProductionQueue,
	createFailedJobService,
	createQueueServices,
	createQueueWorker,
	createSystemQueueServices,
	createTrackedJob,
	FAILED_JOB_SERVICE_TOKEN,
	resolveQueueConfig,
};
