import { classifyPostgresFailure, PersistenceError } from '../database/errors';
import {
	ForbiddenError,
	type HttpError,
	InvalidCredentialsError,
	NOT_A_MEMBER,
	ServiceUnavailableError,
	ValidationError,
} from '../errors/http';
import { appLogger } from '../logging/logger';
import { transportErrorCodes } from '../logging/transportErrorCodes';
import { htmlErrorResponse, type WebErrorView } from '../view/webErrorView';

import { requestPrefersJson } from './contentNegotiation';
import { developmentErrorHint, developmentErrorPage } from './developmentError';
import { formFailureResponse } from './formState';
import type { FormRequestOptions } from './formState';
import { MailDeliveryHttpError, mapRequestError } from './requestError';
import { currentRequestMeta } from './requestMetaContext';
import { loginRedirectLocation } from './safeInternalPath';
import { type FieldErrors, normalizeFieldErrors } from './validationFields';

interface WebErrorResponseOptions {
	enabled?: boolean;
	production?: boolean;
	render?: WebErrorView;
	/** A known HTTP edge outcome already has its own diagnostic record. */
	logServerError?: boolean;
	/** Answer a refused form post with a redirect to the page it came from. */
	forms?: FormRequestOptions;
}

function errorPageTitle(status: number, message: string): string {
	if (status === 404) {
		return 'Not Found';
	}

	if (status === 403) {
		return 'Forbidden';
	}

	// Maintenance and overload: nothing is broken.
	if (status === 503) {
		return 'Service Unavailable';
	}

	if (status >= 500) {
		return 'Server Error';
	}

	return message;
}

function publicErrorMessage(status: number, message: string, production: boolean): string {
	if (status >= 500 && production) {
		return status === 503 ? 'Service Unavailable' : 'Something went wrong.';
	}

	return message;
}

function logServerError(error: unknown, mappedError: HttpError): void {
	// A required column left empty is the application's fault, though the answer refuses the request.
	const fault =
		mappedError.status >= 500 || classifyPostgresFailure(mappedError.cause)?.kind === 'not-null';

	if (!fault || currentRequestMeta().transport?.status !== undefined) {
		return;
	}

	if (mappedError instanceof MailDeliveryHttpError) {
		appLogger.error('Mail delivery unavailable', {
			status: mappedError.status,
			codes: mappedError.delivery.codes,
		});

		return;
	}

	const failures =
		error instanceof PersistenceError && error.code === 'DATABASE_POST_COMMIT_FAILED'
			? error.failedObservers
			: undefined;

	const hint = developmentErrorHint(error, mappedError);

	appLogger.error('Unhandled request error', {
		...(hint ? { hint } : {}),
		...(failures
			? {
					failedCount: failures.length,
					failedObservers: failures
						.slice(0, 16)
						.map(({ position, cause }) => ({ position, codes: transportErrorCodes(cause) })),
				}
			: {}),
		status: mappedError.status,
		// Observer failures are summarised above by code only: their errors carry observer data.
		// Any other failure is logged as itself, so the logger keeps its code, SQLSTATE and cause
		// chain, and adds messages, stacks and constraint names where error details are enabled.
		...(failures ? { code: 'DATABASE_POST_COMMIT_FAILED' } : { error }),
	});
}

async function webErrorResponse(
	error: unknown,
	request?: Request,
	options: WebErrorResponseOptions = {},
): Promise<Response | null> {
	if (
		!request ||
		!(options.enabled ?? currentRequestMeta().viewsEnabled ?? false) ||
		requestPrefersJson(request)
	) {
		return null;
	}

	const redirect = formFailureResponse(error, request);

	if (redirect) {
		return redirect;
	}

	let mappedError = mapRequestError(error);

	const signedIn = currentRequestMeta().presentation?.user;

	// Signing in cannot help someone signed in already who has no role here: they are no member.
	if (mappedError.status === 401 && signedIn && signedIn.role === undefined) {
		mappedError = new ForbiddenError(NOT_A_MEMBER);
	}

	if (options.logServerError !== false) {
		logServerError(error, mappedError);
	}

	if (mappedError.status === 401 && !(mappedError instanceof InvalidCredentialsError)) {
		return Response.redirect(loginRedirectLocation(request), 302);
	}

	const developmentPage = developmentErrorPage(error, mappedError, request);

	if (developmentPage) {
		return developmentPage;
	}

	const errors =
		mappedError instanceof ValidationError || mappedError.name === 'ValidationError'
			? normalizeFieldErrors(mappedError.details)
			: undefined;

	const page = await htmlErrorResponse(
		{
			status: mappedError.status,
			title: errorPageTitle(mappedError.status, mappedError.message),
			message:
				mappedError instanceof MailDeliveryHttpError
					? mappedError.message
					: error instanceof PersistenceError &&
						  error.code === 'DATABASE_POST_COMMIT_FAILED' &&
						  error.data === 'committed'
						? 'Your changes were saved. A follow-up action failed. Do not submit again.'
						: publicErrorMessage(
								mappedError.status,
								mappedError.message,
								options.production ?? currentRequestMeta().webErrorsProduction ?? true,
							),
			errors,
			request,
		},
		options.render,
	);

	if (mappedError instanceof ServiceUnavailableError) {
		page.headers.set('Retry-After', String(mappedError.retryAfterSeconds));
	}

	return page;
}

export type { FieldErrors, WebErrorResponseOptions };
export { logServerError, normalizeFieldErrors, webErrorResponse };
