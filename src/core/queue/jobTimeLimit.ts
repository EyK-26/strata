import { appLogger } from '../logging/logger';

import { MAX_TIMER_MS } from './queueConfig';

/** How long after its limit a handler can still run before the log names it. */
const OVERRUN_REPORT_MS = 5000;

/** Why the signal of an attempt aborts when its job's `timeoutMs` is over. */
class QueueJobTimeoutError extends Error {
	override readonly name = 'QueueJobTimeoutError';
}

/**
 * Runs the handler of one attempt and aborts `limit` once the job's time is over; the attempt
 * then fails, whatever the handler does. It still ends only when the handler does, so that its
 * retry never starts beside it. A handler that runs on is named in the log once.
 */
async function runWithinTimeLimit(
	timeoutMs: number | undefined,
	attempt: { readonly jobName: string; readonly jobId: string; readonly attempt: number },
	limit: AbortController,
	longRunningMs: number | undefined,
	handle: () => Promise<void>,
): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;

	if (timeoutMs !== undefined) {
		timer = setTimeout(() => {
			limit.abort(
				new QueueJobTimeoutError(
					`Job "${attempt.jobName}" exceeded its time limit of ${timeoutMs} ms.`,
				),
			);
			timer = setTimeout(() => {
				appLogger.warn('Queue job still runs after its time limit', { ...attempt, timeoutMs });
			}, OVERRUN_REPORT_MS);
		}, timeoutMs);
	} else if (longRunningMs !== undefined) {
		timer = setTimeout(
			() => {
				appLogger.warn('Queue job without a time limit still runs', attempt);
			},
			Math.min(longRunningMs, MAX_TIMER_MS),
		);
	}

	try {
		await handle();
	} catch (error) {
		// What the handler threw because of the abort says less than the limit itself.
		limit.signal.throwIfAborted();
		throw error;
	} finally {
		clearTimeout(timer);
	}

	limit.signal.throwIfAborted();
}

export { runWithinTimeLimit };
