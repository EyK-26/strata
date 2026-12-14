import { isPostgresError, PersistenceError } from '@getstrata/core/database/errors';
import {
	type HttpError,
	InvalidCredentialsError,
	toHttpError,
	ValidationError,
} from '@getstrata/core/errors/http';
import { appLogger } from '@getstrata/core/logging/logger';

import { htmlErrorResponse, type WebErrorView } from '../view/webErrorView';

import { requestPrefersJson } from './contentNegotiation';
import { mapDatabaseHttpError } from './databaseError';
import { currentRequestMeta } from './requestMetaContext';
import { loginRedirectLocation } from './safeInternalPath';

interface WebErrorResponseOptions {
	enabled?: boolean;
	production?: boolean;
	render?: WebErrorView;
}

type FieldErrors = Record<string, string[]>;

function normalizeFieldErrors(details: unknown): FieldErrors {
	if (!details || typeof details !== 'object' || Array.isArray(details)) {
		return {};
	}

	const errors: FieldErrors = {};

	const entries: [string, unknown][] = Object.entries(details);

	for (const [field, messages] of entries) {
		if (Array.isArray(messages)) {
			errors[field] = messages.map(String);
			continue;
		}

		if (typeof messages === 'string') {
			errors[field] = [messages];
		}
	}

	return errors;
}

function errorPageTitle(status: number, message: string): string {
	if (status === 404) {
		return 'Not Found';
	}

	if (status === 403) {
		return 'Forbidden';
	}

	if (status >= 500) {
		return 'Server Error';
	}

	return message;
}

function publicErrorMessage(status: number, message: string, production: boolean): string {
	if (status >= 500 && production) {
		return 'Something went wrong.';
	}

	return message;
}

// Observer exceptions may contain credentials, SQL or a customer's message.
// Even development logs only receive known diagnostic codes, never arbitrary text.
const transportCodes = new Set([
	'SMTP_CONNECTION_FAILED',
	'SMTP_SOCKET_FAILED',
	'ECONNREFUSED',
	'ECONNRESET',
	'EPIPE',
	'ETIMEDOUT',
	'ENOTFOUND',
	'EAI_AGAIN',
	'ERR_REDIS_CONNECTION_CLOSED',
	'ERR_POSTGRES_SERVER_ERROR',
]);

function observerCodes(cause: unknown): string[] {
	const codes: string[] = [];

	try {
		for (let depth = 0; depth < 5 && typeof cause === 'object' && cause !== null; depth++) {
			const code: unknown = Object.getOwnPropertyDescriptor(cause, 'code')?.value;

			if (typeof code === 'string' && transportCodes.has(code)) {
				codes.push(code);
			}

			cause = Object.getOwnPropertyDescriptor(cause, 'cause')?.value;
		}
	} catch {
		// A thrown proxy can reject reflection.
		return [];
	}

	return codes;
}

function logServerError(error: unknown, mappedError: HttpError): void {
	if (mappedError.status < 500) {
		return;
	}

	const databaseFailure = error instanceof PersistenceError || isPostgresError(error);

	const failures =
		error instanceof PersistenceError && error.code === 'DATABASE_POST_COMMIT_FAILED'
			? error.failedObservers
			: undefined;

	appLogger.error('Unhandled request error', {
		...(failures
			? {
					failedCount: failures.length,
					failedObservers: failures
						.slice(0, 16)
						.map(({ position, cause }) => ({ position, codes: observerCodes(cause) })),
				}
			: {}),
		status: mappedError.status,
		error: databaseFailure ? new Error(mappedError.message) : error,
	});
}

async function webErrorResponse(
	error: unknown,
	request?: Request,
	options: WebErrorResponseOptions = {},
): Promise<Response | null> {
	if (
		currentRequestMeta().errorFormat === 'json' ||
		!request ||
		!(options.enabled ?? currentRequestMeta().viewsEnabled ?? false) ||
		requestPrefersJson(request)
	) {
		return null;
	}

	const mappedError = toHttpError(error) ?? mapDatabaseHttpError(error);

	logServerError(error, mappedError);

	if (mappedError.status === 401 && !(mappedError instanceof InvalidCredentialsError)) {
		return Response.redirect(loginRedirectLocation(request), 302);
	}

	const errors =
		mappedError instanceof ValidationError || mappedError.name === 'ValidationError'
			? normalizeFieldErrors(mappedError.details)
			: undefined;

	return htmlErrorResponse(
		{
			status: mappedError.status,
			title: errorPageTitle(mappedError.status, mappedError.message),
			message: publicErrorMessage(
				mappedError.status,
				mappedError.message,
				options.production ?? currentRequestMeta().webErrorsProduction ?? true,
			),
			errors,
			request,
		},
		options.render,
	);
}

export type { FieldErrors, WebErrorResponseOptions };
export { logServerError, normalizeFieldErrors, webErrorResponse };
