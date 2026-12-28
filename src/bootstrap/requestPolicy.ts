import type { RouteRequestPolicy } from '#core/openapi/registeredRoute';

const MAX_DEADLINE_MS = 2_147_483_647;

const MAX_IDLE_TIMEOUT_SECONDS = 255;

function assertPositiveBodyLimit(limit: number): void {
	if (!Number.isSafeInteger(limit) || limit <= 0) {
		throw new RangeError('Body limit must be a positive safe integer.');
	}
}

function assertRequestDeadline(deadline: number | false): void {
	if (
		deadline !== false &&
		(!Number.isInteger(deadline) || deadline <= 0 || deadline > MAX_DEADLINE_MS)
	) {
		throw new RangeError(
			`Request deadline must be false or an integer from 1 to ${MAX_DEADLINE_MS} ms.`,
		);
	}
}

/** A frozen copy of the policy; a limit out of range is refused. */
function checkedRouteRequestPolicy(policy: RouteRequestPolicy): Readonly<RouteRequestPolicy> {
	const snapshot = Object.freeze({ ...policy });

	const { maxBodyBytes, deadlineMs, idleTimeoutSeconds } = snapshot;

	if (maxBodyBytes !== undefined && maxBodyBytes !== 'upload') {
		assertPositiveBodyLimit(maxBodyBytes);
	}

	if (deadlineMs !== undefined) {
		assertRequestDeadline(deadlineMs);
	}

	if (
		idleTimeoutSeconds !== undefined &&
		(!Number.isInteger(idleTimeoutSeconds) ||
			idleTimeoutSeconds < 0 ||
			idleTimeoutSeconds > MAX_IDLE_TIMEOUT_SECONDS)
	) {
		throw new RangeError(
			`Route idle timeout must be an integer from 0 to ${MAX_IDLE_TIMEOUT_SECONDS} seconds.`,
		);
	}

	return snapshot;
}

export {
	assertPositiveBodyLimit,
	assertRequestDeadline,
	MAX_IDLE_TIMEOUT_SECONDS,
	checkedRouteRequestPolicy,
};
