import type { Server } from 'bun';

import { jsonScimError } from '#core/auth/scimAuthMiddleware';
import { HttpError, PayloadTooLargeError } from '#core/errors/http';
import { createBodyLimit, resolveMaxBodyBytes } from '#core/http/bodySizeLimitMiddleware';
import { currentRequestMeta } from '#core/http/requestMetaContext';
import { errorResponse } from '#core/http/response';
import { resolveMaxUploadBytes } from '#core/http/uploads';
import { webErrorResponse } from '#core/http/webErrorResponse';
import type { FrameworkText } from '#core/language/translate';
import type { RouteRequestPolicy } from '#core/openapi/registeredRoute';
import { renderKernelErrorChrome } from '#core/view/webErrorView';

import { bindDeadline } from '../requestCancellation';
import {
	assertPositiveBodyLimit,
	assertRequestDeadline,
	MAX_IDLE_TIMEOUT_SECONDS,
} from '../requestPolicy';
import { routeRecord } from '../routeRecord';

const DEFAULT_REQUEST_DEADLINE_MS = 9_000;

const DEFAULT_BUN_IDLE_TIMEOUT_SECONDS = 10;

// Bun refuses a declared length over its ceiling before dispatch, without a log line or a body.
// Its own default is kept so that the body limit middleware answers those requests; Bun does
// not buffer what a handler never reads.
const BUN_BODY_CEILING_BYTES = 128 * 1024 * 1024;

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
	limitBody: ReturnType<typeof createBodyLimit>;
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
	message: FrameworkText,
	headers?: ConstructorParameters<typeof Headers>[0],
): Promise<Response> {
	if (currentRequestMeta().scim) {
		return jsonScimError(message, status, headers);
	}

	const error = status === 413 ? new PayloadTooLargeError(message) : new HttpError(status, message);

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
			limitBody = createBodyLimit(maxBodyBytes, (request) =>
				present(request, () => edgeErrorResponse(request, 413, 'Payload Too Large')),
			);
			bodyLimits.set(maxBodyBytes, limitBody);
		}

		return { deadlineMs, idleTimeoutSeconds, limitBody, deadlineResponse };
	};

	const defaultBudget = resolvePolicy();

	return {
		resolve(handler?: unknown) {
			const policy = routeRecord(handler)?.request;

			return policy ? resolvePolicy(policy) : defaultBudget;
		},
		// An explicit native limit is the transport's hard limit and stays exact.
		maxRequestBodySize: () =>
			options.nativeMaxBodyBytes === undefined
				? Math.max(ceiling, BUN_BODY_CEILING_BYTES)
				: ceiling,
		present,
	};
}

function runWithRequestBudget<Result extends Response | undefined>(
	request: Request,
	server: Pick<Server<unknown>, 'timeout'> | undefined,
	budget: RequestBudget,
	work: () => Promise<Result>,
): Promise<Response | Result> {
	// The transport still owns the original work through rollback or late stream cleanup.
	// Settle directly from its observer instead of forwarding through another awaited promise.
	return new Promise<Response | Result>((resolve, reject) => {
		if (budget.idleTimeoutSeconds !== undefined) {
			server?.timeout(request, budget.idleTimeoutSeconds);
		}

		const { deadlineMs } = budget;

		const clientSignal = request.signal;

		const transport = currentRequestMeta().transport;

		const interruptedResponse = () => {
			// Bun has already sent its own 413 when it aborts an oversized chunked upload.
			// Bun exposes no distinct code. nativeHttpControls.integration.test.ts exercises
			// this exact reason on a live server so a runtime wording change is visible.
			// Other AbortErrors, including a closed connection, are still disconnects.
			const reason: unknown = clientSignal.reason;

			const status =
				reason instanceof DOMException &&
				reason.name === 'AbortError' &&
				reason.message === 'Request body exceeded maxRequestBodySize'
					? 413
					: 499;

			if (transport) {
				transport.status = status;
			}

			return new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
		};

		if (clientSignal.aborted) {
			void request.body?.cancel(clientSignal.reason).catch(() => undefined);

			resolve(interruptedResponse());

			return;
		}

		let timer: ReturnType<typeof setTimeout> | undefined;

		const deadline = deadlineMs === false ? undefined : bindDeadline(request, clientSignal);

		let interruption: { reason: unknown } | undefined;

		const detach = (timeout?: DOMException) => {
			if (timer !== undefined) {
				clearTimeout(timer);
			}

			clientSignal.removeEventListener('abort', onDisconnect);
			deadline?.detach(timeout);
		};

		const onDisconnect = () => {
			interruption = { reason: clientSignal.reason };
			detach();

			resolve(interruptedResponse());
		};

		clientSignal.addEventListener('abort', onDisconnect, { once: true });
		try {
			if (deadlineMs !== false) {
				timer = setTimeout(() => {
					const reason = new DOMException('Request deadline exceeded.', 'TimeoutError');

					interruption = { reason };

					if (transport) {
						transport.status = 504;
					}

					detach(reason);
					// A custom error renderer can throw before returning its promise.
					resolve(Promise.resolve().then(() => budget.deadlineResponse(request)));
				}, deadlineMs);
			}

			void work().then(
				(response) => {
					if (interruption) {
						const { reason } = interruption;

						void Promise.resolve()
							.then(() => response?.body?.cancel(reason))
							.catch(() => undefined);

						return;
					}

					detach();
					resolve(response);
				},
				(error) => {
					if (!interruption) {
						detach();
						reject(error);
					}
				},
			);
		} catch (error) {
			detach();
			reject(error);
		}
	});
}

export type { RequestBudget };
export { createRequestBudgets, edgeErrorResponse, runWithRequestBudget };
