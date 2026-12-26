import type { QueueDispatcher } from '#core/queue/index';

/** A dispatcher that runs each job at once, for tests that need a queue but no transport. */
function inlineQueue(): QueueDispatcher {
	return Object.freeze({
		async dispatch(job, payload) {
			await job.handle(payload);
		},
	} satisfies QueueDispatcher);
}

export { inlineQueue };
