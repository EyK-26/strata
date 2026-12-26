import type { Job, QueueDispatcher, QueueDispatchOptions } from '#core/queue/index';
import type { JobRegistry } from '#core/queue/jobRegistry';
import type { QueueHandoff, QueueIdentity } from '#core/queue/queueHandoff';
import { snapshotQueuePayload } from '#core/queue/queuePayload';

/** Dispatch under an identity the test trusts, sealed as the application's own dispatch is. */
export function createIdentityQueue(
	queue: QueueDispatcher,
	registry: JobRegistry,
	handoff: QueueHandoff,
	identity: QueueIdentity,
): QueueDispatcher {
	const captured = structuredClone(identity);

	return Object.freeze({
		async dispatch<TPayload extends object>(
			job: Job<TPayload>,
			payload: TPayload,
			options?: QueueDispatchOptions,
		): Promise<void> {
			const name = registry.requireName(job);

			const snapshot = snapshotQueuePayload(payload) as TPayload;

			await queue.dispatch(job, snapshot, {
				immediate: options?.immediate,
				handoff: handoff.seal(name, snapshot, captured),
			});
		},
	});
}
