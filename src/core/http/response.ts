import { HttpError } from '@getstrata/core/errors/http';
import {
	logServerError,
	webErrorResponse,
	type WebErrorResponseOptions,
} from '@getstrata/core/http/webErrorResponse';

import { jsonScimError } from '../auth/scimAuthMiddleware';

import { developmentErrorDebug } from './developmentError';
import type { Middleware } from './middleware';
import { ApplicationUnavailableError, mapRequestError } from './requestError';
import { currentRequestMeta, runWithRequestMeta } from './requestMetaContext';

function jsonResponse(data: unknown, init: ResponseInit = {}): Response {
	return Response.json(data, {
		status: init.status ?? 200,
		headers: init.headers,
	});
}

/** Explicit private payloads (identity, credentials and CSRF); public JSON defaults stay unchanged. */
function privateJsonResponse(data: unknown, init: ResponseInit = {}): Response {
	const response = jsonResponse(data, init);

	response.headers.set('Cache-Control', 'private, no-store');

	return response;
}

function createdResponse(data: unknown, init: ResponseInit = {}): Response {
	return jsonResponse(data, { ...init, status: init.status ?? 201 });
}

function noContentResponse(): Response {
	return new Response(null, { status: 204 });
}

/** The JSON body of every error the framework answers with. */
function errorBody({ message, code, details }: Pick<HttpError, 'message' | 'code' | 'details'>): {
	error: string;
	code: string;
	details?: unknown;
} {
	return { error: message, code, ...(details === undefined ? {} : { details }) };
}

function errorResponse(
	error: unknown,
	request = currentRequestMeta().request,
	log = true,
): Response {
	const mappedError = mapRequestError(error);

	if (log) {
		logServerError(error, mappedError);
	}

	const { scim, jsonErrorRenderer } = currentRequestMeta();

	const retryAfter: Record<string, string> =
		mappedError instanceof ApplicationUnavailableError
			? { 'Retry-After': String(mappedError.retryAfterSeconds) }
			: {};

	if (scim) {
		return jsonScimError(mappedError.message, mappedError.status, retryAfter);
	}

	const init = {
		status: mappedError.status,
		headers: { 'Cache-Control': 'no-store', ...retryAfter },
	};

	const debug = developmentErrorDebug(error, mappedError);

	if (jsonErrorRenderer && request) {
		try {
			const { status, message, details, code } = mappedError;

			const body = jsonErrorRenderer(Object.freeze({ status, message, details, code }), request);

			// Only an object body has room for another member.
			return Response.json(
				debug && body && typeof body === 'object' && !Array.isArray(body)
					? { ...body, debug }
					: body,
				init,
			);
		} catch (renderError) {
			// An application serializer may fail. Preserve the underlying refusal and headers.
			logServerError(renderError, mapRequestError(renderError));
		}
	}

	return Response.json({ ...errorBody(mappedError), ...(debug ? { debug } : {}) }, init);
}

/**
 * A refusal a handler answers with instead of throwing, so that what it wrote so far is kept.
 * The body is that of a thrown `HttpError`.
 */
function refusalResponse(
	status: number,
	message: string,
	code?: string,
	request?: Request,
): Response {
	const response = errorResponse(
		new HttpError(status, message, undefined, code),
		request ?? currentRequestMeta().request,
		false,
	);

	response.headers.set('Cache-Control', 'private, no-store');

	return response;
}

function withErrorHandling<THandler extends (request: Request) => Response | Promise<Response>>(
	handler: THandler,
	options?: WebErrorResponseOptions,
): (...args: Parameters<THandler>) => Promise<Response>;
function withErrorHandling<TArgs extends unknown[]>(
	handler: (...args: TArgs) => Response | Promise<Response>,
	options?: WebErrorResponseOptions,
): (...args: TArgs) => Promise<Response>;
function withErrorHandling<TArgs extends unknown[]>(
	handler: (...args: TArgs) => Response | Promise<Response>,
	options: WebErrorResponseOptions = {},
): (...args: TArgs) => Promise<Response> {
	const captured = { ...options };

	return async (...args: TArgs): Promise<Response> => {
		try {
			return await handler(...args);
		} catch (error) {
			const request = args.find((arg): arg is Request => arg instanceof Request);

			const webResponse = await webErrorResponse(error, request, captured);

			if (webResponse) {
				return webResponse;
			}

			return errorResponse(error);
		}
	};
}

function withJsonErrorHandling<THandler extends (request: Request) => Response | Promise<Response>>(
	handler: THandler,
): (...args: Parameters<THandler>) => Promise<Response>;
function withJsonErrorHandling<TArgs extends unknown[]>(
	handler: (...args: TArgs) => Response | Promise<Response>,
): (...args: TArgs) => Promise<Response>;
function withJsonErrorHandling<TArgs extends unknown[]>(
	handler: (...args: TArgs) => Response | Promise<Response>,
): (...args: TArgs) => Promise<Response> {
	return async (...args: TArgs): Promise<Response> => {
		try {
			return await handler(...args);
		} catch (error) {
			return errorResponse(error);
		}
	};
}

async function renderJsonFailure(next: () => Promise<Response>): Promise<Response> {
	try {
		return await next();
	} catch (error) {
		return errorResponse(error);
	}
}

function createJsonErrorMiddleware(): Middleware {
	return (request, next) => {
		const meta = currentRequestMeta();

		if (meta.request === request && meta.errorFormat === 'json') {
			return renderJsonFailure(next);
		}

		return runWithRequestMeta({ ...meta, request, errorFormat: 'json' }, () =>
			renderJsonFailure(next),
		);
	};
}

function createWebErrorMiddleware(options: WebErrorResponseOptions = {}): Middleware {
	const captured = { ...options };

	return (request, next) =>
		runWithRequestMeta(
			{
				...currentRequestMeta(),
				errorFormat: 'web',
				webErrorView: captured.render,
				viewsEnabled: captured.enabled ?? false,
				forms: captured.enabled ? captured.forms : undefined,
				webErrorsProduction: captured.production ?? true,
			},
			() => withErrorHandling(async (_request: Request) => next(), captured)(request),
		);
}

export {
	createdResponse,
	createJsonErrorMiddleware,
	createWebErrorMiddleware,
	errorResponse,
	jsonResponse,
	noContentResponse,
	privateJsonResponse,
	refusalResponse,
	withErrorHandling,
	withJsonErrorHandling,
};
