import type { Job } from './job';
import { MAX_TIMER_MS } from './queueConfig';

type JobLimits = Pick<Job, 'maxAttempts' | 'backoffMs' | 'timeoutMs'>;

function assertLimit(
	name: keyof JobLimits,
	value: number | undefined,
	minimum: number,
	maximum: number,
): void {
	if (value !== undefined && (!Number.isSafeInteger(value) || value < minimum || value > maximum)) {
		throw new RangeError(`Job ${name} must be an integer between ${minimum} and ${maximum}.`);
	}
}

/** Reads the limits of a job once. Throws for one that the queue could not keep. */
export function readJobLimits({ maxAttempts, backoffMs, timeoutMs }: JobLimits): JobLimits {
	assertLimit('maxAttempts', maxAttempts, 1, Number.MAX_SAFE_INTEGER);
	assertLimit('backoffMs', backoffMs, 0, MAX_TIMER_MS);
	assertLimit('timeoutMs', timeoutMs, 1, MAX_TIMER_MS);

	return { maxAttempts, backoffMs, timeoutMs };
}
