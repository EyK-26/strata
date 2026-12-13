import {
	createBodySizeLimitMiddleware,
	resolveMaxBodyBytes,
} from '@getstrata/core/http/bodySizeLimitMiddleware';
import { resolveMaxUploadBytes } from '@getstrata/core/http/uploads';
import type { Server } from 'bun';

import {
	assertPositiveBodyLimit,
	assertRequestDeadline,
	MAX_IDLE_TIMEOUT_SECONDS,
	readRouteRequestPolicy,
	type RouteRequestPolicy,
} from '../requestPolicy';

const DEFAULT_REQUEST_DEADLINE_MS = 9_000;

const DEFAULT_BUN_IDLE_TIMEOUT_SECONDS = 10;

type PublicResponse = (
	request: Request,
	work: () => Response | Promise<Response>,
) => Promise<Response>;

interface RequestBudgetOptions {
	maxBodyBytes?: number;
	maxUploadBytes?: number;
	nativeMaxBodyBytes?: number;
	deadlineMs?: number | false;
	nativeIdleTimeoutSeconds?: number;
	respond?: PublicResponse;
}

interface RequestBudget {
	deadlineMs: number | false;
	idleTimeoutSeconds?: number;
	limitBody: ReturnType<typeof createBodySizeLimitMiddleware>;
	deadlineResponse(request: Request): Promise<Response>;
}

function resolveIdleTimeout(
	idleOverride: number | undefined,
	nativeIdle: number,
	deadlineMs: number | false,
): number | undefined {
	if (idleOverride === undefined && (deadlineMs === false || nativeIdle === 0)) {
		return undefined;
	}

	if (idleOverride === 0 || deadlineMs === false) {
		return idleOverride;
	}

	// The platform must leave time for the HTTP deadline to write its response.
	const minimum = Math.ceil(deadlineMs / 1_000) + 1;

	if (idleOverride === undefined && nativeIdle >= minimum) {
		return undefined;
	}

	return minimum > MAX_IDLE_TIMEOUT_SECONDS ? 0 : Math.max(idleOverride ?? nativeIdle, minimum);
}

function createRequestBudgets(options: RequestBudgetOptions = {}) {
	const appBodyBytes = options.maxBodyBytes ?? resolveMaxBodyBytes();

	const nativeBodyBytes = options.nativeMaxBodyBytes ?? appBodyBytes;

	const maxUploadBytes = options.maxUploadBytes ?? resolveMaxUploadBytes();

	const deadline = options.deadlineMs ?? DEFAULT_REQUEST_DEADLINE_MS;

	const nativeIdle = options.nativeIdleTimeoutSeconds ?? DEFAULT_BUN_IDLE_TIMEOUT_SECONDS;

	assertPositiveBodyLimit(appBodyBytes);
	assertPositiveBodyLimit(nativeBodyBytes);
	assertPositiveBodyLimit(maxUploadBytes);
	assertRequestDeadline(deadline);

	const defaultBodyBytes = Math.min(appBodyBytes, nativeBodyBytes);

	let ceiling = Math.max(defaultBodyBytes, nativeBodyBytes);

	const present: PublicResponse = async (request, work) =>
		options.respond ? options.respond(request, work) : work();

	const deadlineResponse = (request: Request) =>
		present(
			request,
			() =>
				new Response('Gateway Timeout', { status: 504, headers: { 'cache-control': 'no-store' } }),
		);

	const bodyLimits = new Map<number, RequestBudget['limitBody']>();

	const resolvePolicy = (policy?: RouteRequestPolicy): RequestBudget => {
		const maxBodyBytes =
			policy?.maxBodyBytes === 'upload'
				? maxUploadBytes
				: (policy?.maxBodyBytes ?? defaultBodyBytes);

		const deadlineMs = policy?.deadlineMs ?? deadline;

		const idleTimeoutSeconds = resolveIdleTimeout(
			policy?.idleTimeoutSeconds,
			nativeIdle,
			deadlineMs,
		);

		ceiling = Math.max(ceiling, maxBodyBytes);

		let limitBody = bodyLimits.get(maxBodyBytes);

		if (!limitBody) {
			limitBody = createBodySizeLimitMiddleware(maxBodyBytes, (request, response) =>
				present(request, () => response),
			);
			bodyLimits.set(maxBodyBytes, limitBody);
		}

		return { deadlineMs, idleTimeoutSeconds, limitBody, deadlineResponse };
	};

	const defaultBudget = resolvePolicy();

	return {
		resolve(handler?: unknown) {
			const policy = readRouteRequestPolicy(handler);

			return policy ? resolvePolicy(policy) : defaultBudget;
		},
		maxRequestBodySize: () => ceiling,
		present,
	};
}

async function runWithRequestBudget<Result extends Response | undefined>(
	request: Request,
	server: Pick<Server<unknown>, 'timeout'> | undefined,
	budget: RequestBudget,
	work: () => Promise<Result>,
): Promise<Response | Result> {
	if (budget.idleTimeoutSeconds !== undefined) {
		server?.timeout(request, budget.idleTimeoutSeconds);
	}

	const { deadlineMs } = budget;

	const clientSignal = request.signal;

	if (deadlineMs === false || clientSignal.aborted) {
		return work();
	}

	const controller = new AbortController();

	const signal = AbortSignal.any([clientSignal, controller.signal]);

	// Keep the native request and its Bun metadata for requestIP, timeout and WebSocket upgrade.
	Object.defineProperty(request, 'signal', { value: signal, configurable: true });

	const expired = Symbol('request deadline');

	let timer: ReturnType<typeof setTimeout> | undefined;

	const elapsed = new Promise<typeof expired>((resolve) => {
		timer = setTimeout(() => {
			resolve(expired);
			controller.abort(new DOMException('Request deadline exceeded.', 'TimeoutError'));
		}, deadlineMs);
	});

	const stopTimer = () => clearTimeout(timer);

	clientSignal.addEventListener('abort', stopTimer, { once: true });

	try {
		const pending = work();

		const result = await Promise.race([pending, elapsed]);

		if (result !== expired) {
			return result;
		}

		// Business work remains tracked until it settles. A stream produced after the timeout
		// no longer has a client, so give its cancellation hook a chance to release resources.
		void pending.then((response) => response?.body?.cancel(signal.reason)).catch(() => undefined);

		return await budget.deadlineResponse(request);
	} finally {
		stopTimer();
		clientSignal.removeEventListener('abort', stopTimer);
	}
}

export type { RequestBudget };
export { createRequestBudgets, runWithRequestBudget };
