const requestPolicyKey = Symbol.for('@getstrata/route-request-policy');

const MAX_DEADLINE_MS = 2_147_483_647;

const MAX_IDLE_TIMEOUT_SECONDS = 255;

/**
 * A route can opt out of both time limits for SSE or a long-running export with
 * `{ deadlineMs: false, idleTimeoutSeconds: 0 }`. The latter calls Bun's
 * `server.timeout(request, 0)` for that request only.
 */
interface RouteRequestPolicy {
	/** Override the application body limit, or use its configured upload limit. */
	readonly maxBodyBytes?: number | 'upload';
	/** Milliseconds to produce response headers. Set false for long exports or streams. */
	readonly deadlineMs?: number | false;
	/** Bun's per-request idle timeout, including during streaming. Set 0 to disable it. */
	readonly idleTimeoutSeconds?: number;
}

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

function withRouteRequestPolicy<Handler extends (...args: never[]) => unknown>(
	handler: Handler,
	policy: RouteRequestPolicy,
): Handler {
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

	return Object.defineProperty(handler, requestPolicyKey, { value: snapshot });
}

function readRouteRequestPolicy(handler: unknown): RouteRequestPolicy | undefined {
	return typeof handler === 'function'
		? Object.getOwnPropertyDescriptor(handler, requestPolicyKey)?.value
		: undefined;
}

function inheritRouteRequestPolicy<Wrapped>(handler: unknown, wrapped: Wrapped): Wrapped {
	const policy = readRouteRequestPolicy(handler);

	return policy && typeof wrapped === 'function'
		? Object.defineProperty(wrapped, requestPolicyKey, { value: policy })
		: wrapped;
}

export type { RouteRequestPolicy };
export {
	assertPositiveBodyLimit,
	assertRequestDeadline,
	inheritRouteRequestPolicy,
	MAX_IDLE_TIMEOUT_SECONDS,
	readRouteRequestPolicy,
	withRouteRequestPolicy,
};
