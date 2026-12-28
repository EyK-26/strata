import { AuthenticationRequiredError } from '../auth/authOutcome';
import { PolicyDeniedError } from '../auth/policy';
import { RecordNotFoundError } from '../database/errors';
import { fieldTexts, frameworkText, visitorText } from '../language/language';
import type { FrameworkText } from '../language/translate';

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
} satisfies Record<number, FrameworkText>);

/** A message that reveals nothing beyond the status itself. */
function defaultHttpMessage(status: number): string {
	return (
		DEFAULT_HTTP_MESSAGES[status] ?? (status < 500 ? 'Request failed' : 'Internal server error.')
	);
}

/**
 * The `code` of a refusal that says no more than its status. A refusal a client answers
 * differently names its own.
 */
const DEFAULT_HTTP_CODES: Readonly<Record<number, string>> = Object.freeze({
	400: 'bad_request',
	401: 'unauthorized',
	403: 'forbidden',
	404: 'not_found',
	405: 'method_not_allowed',
	408: 'request_timeout',
	409: 'conflict',
	412: 'precondition_failed',
	413: 'payload_too_large',
	415: 'unsupported_media_type',
	422: 'validation_failed',
	423: 'password_confirmation_required',
	429: 'too_many_requests',
	500: 'internal_error',
	502: 'bad_gateway',
	503: 'service_unavailable',
	504: 'gateway_timeout',
});

function defaultHttpCode(status: number): string {
	return DEFAULT_HTTP_CODES[status] ?? (status < 500 ? 'request_failed' : 'internal_error');
}

class HttpError extends Error {
	readonly status: number;
	readonly details?: unknown;
	/** A stable machine-readable reason, in snake case. */
	readonly code: string;

	constructor(status: number, message: string, code?: string, details?: unknown) {
		super(message);
		this.name = new.target.name;
		this.status = status;
		this.details = details;
		this.code = code ?? defaultHttpCode(status);
	}
}

class BadRequestError extends HttpError {
	constructor(message: string = defaultHttpMessage(400), code?: string, details?: unknown) {
		super(400, message, code, details);
	}
}

class NotFoundError extends HttpError {
	constructor(message: string = defaultHttpMessage(404), code?: string, details?: unknown) {
		super(404, message, code, details);
	}
}

class ConflictError extends HttpError {
	constructor(message: string = defaultHttpMessage(409), code?: string, details?: unknown) {
		super(409, message, code, details);
	}
}

class UnprocessableEntityError extends HttpError {
	constructor(message: string = defaultHttpMessage(422), code?: string, details?: unknown) {
		super(422, message, code, details);
	}
}

class ValidationError extends HttpError {
	constructor(message: string = 'The given data was invalid.', details?: unknown, code?: string) {
		// Every field error passes here, so an author's own is translated too.
		super(422, message, code, fieldTexts(details));
	}
}

class ForbiddenError extends HttpError {
	constructor(message: string = defaultHttpMessage(403), code?: string, details?: unknown) {
		super(403, message, code, details);
	}
}

/** What a signed-in account that is no member of the workspace is told when it is refused. */
const NOT_A_MEMBER =
	'Your account is not a member of this workspace yet. Ask a workspace administrator to invite you.';

class UnauthorizedError extends HttpError {
	constructor(message: string = defaultHttpMessage(401), code?: string, details?: unknown) {
		super(401, message, code, details);
	}
}

/** A supplied credential failed verification; retrying via login redirect cannot repair it. */
class InvalidCredentialsError extends UnauthorizedError {}

class PayloadTooLargeError extends HttpError {
	constructor(message: string = defaultHttpMessage(413), code?: string, details?: unknown) {
		super(413, message, code, details);
	}
}

class PreconditionFailedError extends HttpError {
	constructor(message: string = defaultHttpMessage(412), code?: string, details?: unknown) {
		super(412, message, code, details);
	}
}

/** What failed was never started, for want of a free resource: the request can be sent again shortly. */
class ServiceUnavailableError extends HttpError {
	readonly retryAfterSeconds = 1;

	constructor(message: string = 'Service Unavailable') {
		super(503, message);
	}
}

class InternalServerError extends HttpError {
	constructor(message: string = defaultHttpMessage(500), code?: string, details?: unknown) {
		super(500, message, code, details);
	}
}

/** The message of a missing record, naming it where the error does. */
function notFoundMessage({ message, record }: RecordNotFoundError): string {
	return record
		? frameworkText(':model :id not found.', {
				model: visitorText(record.model),
				id: record.id,
			})
		: message;
}

/** The response to a refusal by a policy. */
function policyRefusal(denial: PolicyDeniedError): ForbiddenError {
	return denial.withheld
		? new ForbiddenError(denial.withheld, 'ability_withheld')
		: new ForbiddenError();
}

/**
 * Whether a concealed record may answer this refusal as missing. One the user can lift by
 * setting up their account is said instead.
 */
function concealableRefusal(error: unknown): boolean {
	return error instanceof PolicyDeniedError ? !error.withheld : error instanceof ForbiddenError;
}

function toHttpError(error: unknown): HttpError | null {
	if (error instanceof AuthenticationRequiredError) {
		return new UnauthorizedError(error.message);
	}

	if (error instanceof RecordNotFoundError) {
		return new NotFoundError(notFoundMessage(error));
	}

	if (error instanceof PolicyDeniedError) {
		return policyRefusal(error);
	}

	return error instanceof HttpError ? error : null;
}

export {
	BadRequestError,
	concealableRefusal,
	ConflictError,
	ForbiddenError,
	HttpError,
	InternalServerError,
	InvalidCredentialsError,
	NOT_A_MEMBER,
	NotFoundError,
	PayloadTooLargeError,
	PreconditionFailedError,
	policyRefusal,
	ServiceUnavailableError,
	toHttpError,
	UnauthorizedError,
	UnprocessableEntityError,
	ValidationError,
};
