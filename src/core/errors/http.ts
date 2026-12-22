import { AuthenticationRequiredError } from '@getstrata/core/auth/authOutcome';
import { PolicyDeniedError } from '@getstrata/core/auth/policy';
import { RecordNotFoundError } from '@getstrata/core/database/errors';

/** Client-safe default messages, shared by the framework error classes. */
const DEFAULT_HTTP_MESSAGES: Readonly<Record<number, string>> = Object.freeze({
	400: 'Bad Request',
	401: 'Unauthorized',
	403: 'Forbidden',
	404: 'Not Found',
	409: 'Conflict',
	412: 'Precondition Failed',
	413: 'Payload Too Large',
	422: 'Unprocessable Entity',
	500: 'Internal server error.',
});

/** A message that reveals nothing beyond the status itself. */
function defaultHttpMessage(status: number): string {
	return (
		DEFAULT_HTTP_MESSAGES[status] ?? (status < 500 ? 'Request failed' : 'Internal server error.')
	);
}

class HttpError extends Error {
	readonly status: number;
	readonly details?: unknown;

	constructor(status: number, message: string, details?: unknown) {
		super(message);
		this.name = new.target.name;
		this.status = status;
		this.details = details;
	}
}

// A known, client-actionable delivery failure. Keep the upstream exception private.
class MailDeliveryUnavailableError extends HttpError {
	constructor(readonly codes: readonly string[]) {
		super(503, 'Mail delivery is unavailable. Try again later.');
	}
}

class BadRequestError extends HttpError {
	constructor(message: string = defaultHttpMessage(400), details?: unknown) {
		super(400, message, details);
	}
}

class NotFoundError extends HttpError {
	constructor(message: string = defaultHttpMessage(404), details?: unknown) {
		super(404, message, details);
	}
}

class ConflictError extends HttpError {
	constructor(message: string = defaultHttpMessage(409), details?: unknown) {
		super(409, message, details);
	}
}

class UnprocessableEntityError extends HttpError {
	constructor(message: string = defaultHttpMessage(422), details?: unknown) {
		super(422, message, details);
	}
}

class ValidationError extends HttpError {
	constructor(message: string = 'Validation failed', details?: unknown) {
		super(422, message, details);
	}
}

class ForbiddenError extends HttpError {
	constructor(message: string = defaultHttpMessage(403), details?: unknown) {
		super(403, message, details);
	}
}

class UnauthorizedError extends HttpError {
	constructor(message: string = defaultHttpMessage(401), details?: unknown) {
		super(401, message, details);
	}
}

/** A supplied credential failed verification; retrying via login redirect cannot repair it. */
class InvalidCredentialsError extends UnauthorizedError {}

class PayloadTooLargeError extends HttpError {
	constructor(message: string = defaultHttpMessage(413), details?: unknown) {
		super(413, message, details);
	}
}

class PreconditionFailedError extends HttpError {
	constructor(message: string = defaultHttpMessage(412), details?: unknown) {
		super(412, message, details);
	}
}

class InternalServerError extends HttpError {
	constructor(message: string = defaultHttpMessage(500), details?: unknown) {
		super(500, message, details);
	}
}

interface HttpErrorLike {
	status: number;
	message: string;
	details?: unknown;
}

function isHttpErrorLike(error: unknown): error is HttpErrorLike {
	if (typeof error !== 'object' || error === null) {
		return false;
	}

	const status = 'status' in error ? error.status : undefined;

	return (
		typeof status === 'number' &&
		Number.isInteger(status) &&
		status >= 400 &&
		status < 600 &&
		'message' in error &&
		typeof error.message === 'string'
	);
}

function toHttpError(error: unknown): HttpError | null {
	if (error instanceof AuthenticationRequiredError) {
		return new UnauthorizedError(error.message);
	}

	if (error instanceof RecordNotFoundError) {
		return new NotFoundError(error.message);
	}

	if (error instanceof PolicyDeniedError) {
		return new ForbiddenError();
	}

	if (error instanceof HttpError) {
		return error;
	}

	if (!isHttpErrorLike(error)) {
		return null;
	}

	// A foreign error (SDK or fetch client) keeps only its status: its message and
	// details may carry upstream secrets or internals and never reach the client.
	return new HttpError(error.status, defaultHttpMessage(error.status));
}

export {
	BadRequestError,
	ConflictError,
	ForbiddenError,
	HttpError,
	InternalServerError,
	InvalidCredentialsError,
	isHttpErrorLike,
	MailDeliveryUnavailableError,
	NotFoundError,
	PayloadTooLargeError,
	PreconditionFailedError,
	toHttpError,
	UnauthorizedError,
	UnprocessableEntityError,
	ValidationError,
};
