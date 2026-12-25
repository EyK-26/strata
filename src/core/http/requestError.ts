import { PersistenceError } from '@getstrata/core/database/errors';
import { HttpError } from '@getstrata/core/errors/http';

import { MailDeliveryUnavailableError } from '../mail/deliveryError';

import { mapDatabaseHttpError } from './databaseError';

export class MailDeliveryHttpError extends HttpError {
	constructor(readonly delivery: MailDeliveryUnavailableError) {
		super(503, 'Mail delivery is unavailable. Try again later.');
	}
}

/** An application still starting, or already stopping: the request can be sent again. */
export class ApplicationUnavailableError extends HttpError {
	readonly retryAfterSeconds = 1;

	constructor() {
		super(503, 'Service Unavailable', undefined, 'service_unavailable');
	}
}

/** By code: an application's own state error is the runtime's, not a class transports share. */
function isApplicationNotReady(error: unknown): boolean {
	return Error.isError(error) && 'code' in error && error.code === 'APPLICATION_NOT_READY';
}

/** Resolve delivery-specific responses before the generic database error mapping. */
export function mapRequestError(error: unknown): HttpError {
	if (isApplicationNotReady(error)) {
		return Object.assign(new ApplicationUnavailableError(), { cause: error });
	}

	let delivery = error;

	if (
		error instanceof PersistenceError &&
		error.code === 'DATABASE_POST_COMMIT_FAILED' &&
		error.data === 'committed'
	) {
		const failed = error.failedObservers;

		// Never hide another failed observer behind a mail-specific response.
		if (failed?.length === 1) {
			delivery = failed[0]?.cause;
		}
	}

	return Error.isError(delivery) && delivery instanceof MailDeliveryUnavailableError
		? new MailDeliveryHttpError(delivery)
		: mapDatabaseHttpError(error);
}
