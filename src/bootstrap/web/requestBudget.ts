import { jsonScimError } from '@getstrata/core/auth/scimAuthMiddleware';
import { HttpError } from '@getstrata/core/errors/http';
import {
	createBodySizeLimitMiddleware,
	resolveMaxBodyBytes,
} from '@getstrata/core/http/bodySizeLimitMiddleware';
import { currentRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { errorResponse } from '@getstrata/core/http/response';
import { resolveMaxUploadBytes } from '@getstrata/core/http/uploads';
import { webErrorResponse } from '@getstrata/core/http/webErrorResponse';
import { renderKernelErrorChrome } from '@getstrata/core/view';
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

async function edgeErrorResponse(
	request: Request,
	status: number,
	message: string,
	headers?: ConstructorParameters<typeof Headers>[0],
): Promise<Response> {
	if (currentRequestMeta().scim) {
		return jsonScimError(message, status, headers);
	}

	const error = new HttpError(status, message);

	const html = await webErrorResponse(error, request, {
		production: false,
		logServerError: false,
		// A failed deadline cannot depend on the application renderer finishing.
		...(status === 504 ? { render: async (input) => renderKernelErrorChrome(input) } : {}),
	});

	const response = html ?? errorResponse(error, request, false);

	for (const [name, value] of new Headers(headers)) {
		response.headers.set(name, value);
	}

	return response;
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
		present(request, () => edgeErrorResponse(request, 504, 'Request deadline exceeded.'));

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
				present(request, () => edgeErrorResponse(request, response.status, 'Payload Too Large')),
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

	const transport = currentRequestMeta().transport;

	const controller = deadlineMs === false ? undefined : new AbortController();

	const signal = controller ? AbortSignal.any([clientSignal, controller.signal]) : clientSignal;

	// Keep the native request and its Bun metadata for requestIP, timeout and WebSocket upgrade.
	if (signal !== clientSignal) {
		Object.defineProperty(request, 'signal', { value: signal, configurable: true });
	}

	let timer: ReturnType<typeof setTimeout> | undefined;

	let onDisconnect: (() => void) | undefined;

	const interrupted = new Promise<499 | 504>((resolve) => {
		onDisconnect = () => {
			if (transport) {
				transport.status ??= 499;
			}

			resolve(499);
		};

		if (clientSignal.aborted) {
			onDisconnect();
		} else {
			clientSignal.addEventListener('abort', onDisconnect, { once: true });
		}

		if (controller && deadlineMs !== false && !clientSignal.aborted) {
			timer = setTimeout(() => {
				if (transport) {
					transport.status = 504;
				}

				resolve(504);
				controller.abort(new DOMException('Request deadline exceeded.', 'TimeoutError'));
			}, deadlineMs);
		}
	});

	try {
		if (clientSignal.aborted) {
			void request.body?.cancel(clientSignal.reason).catch(() => undefined);

			return new Response(null, { status: 499, headers: { 'Cache-Control': 'no-store' } });
		}

		const pending = work();

		const result = await Promise.race([interrupted, pending]);

		if (result !== 499 && result !== 504) {
			return result;
		}

		// Business work remains tracked until it settles. A stream produced after cancellation
		// no longer has a client, so give its cancellation hook a chance to release resources.
		void pending.then((response) => response?.body?.cancel(signal.reason)).catch(() => undefined);

		return result === 504
			? await budget.deadlineResponse(request)
			: new Response(null, { status: 499, headers: { 'Cache-Control': 'no-store' } });
	} finally {
		clearTimeout(timer);

		if (onDisconnect) {
			clientSignal.removeEventListener('abort', onDisconnect);
		}
	}
}

export type { RequestBudget };
export { createRequestBudgets, edgeErrorResponse, runWithRequestBudget };
