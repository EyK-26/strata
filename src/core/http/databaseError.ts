import {
	isPostgresError,
	mapDatabaseError,
	PersistenceError,
	QueryInputError,
} from '@getstrata/core/database/errors';
import {
	BadRequestError,
	ConflictError,
	HttpError,
	InternalServerError,
	toHttpError,
	UnprocessableEntityError,
} from '@getstrata/core/errors/http';

import { MailDeliveryUnavailableError } from '../mail/deliveryError';

export class MailDeliveryHttpError extends HttpError {
	constructor(readonly delivery: MailDeliveryUnavailableError) {
		super(503, delivery.message);
	}
}

function preserveCause(mapped: HttpError, cause: unknown): HttpError {
	Object.defineProperty(mapped, 'cause', { value: cause, writable: true, configurable: true });

	return mapped;
}

/** Transport-only status mapping; persistence never imports response classes. */
function mapDatabaseHttpError(error: unknown): HttpError {
	const existing = toHttpError(error);

	if (existing) {
		return existing;
	}

	if (error instanceof MailDeliveryUnavailableError) {
		return new MailDeliveryHttpError(error);
	}

	if (error instanceof QueryInputError) {
		return preserveCause(new BadRequestError('Query input is invalid.'), error);
	}

	if (!(error instanceof PersistenceError) && !isPostgresError(error)) {
		return preserveCause(new InternalServerError(), error);
	}

	const outer = mapDatabaseError(error);

	let failure = outer;

	if (
		(outer.code === 'DATABASE_TRANSACTION_UNKNOWN' ||
			outer.code === 'DATABASE_TRANSACTION_FAILED') &&
		outer.data !== 'committed'
	) {
		const cause = Object.getOwnPropertyDescriptor(outer, 'cause')?.value;

		// A single native constraint can determine an HTTP status without determining
		// transaction durability. Never traverse unrelated causes or cleanup aggregates.
		if (
			!(cause instanceof AggregateError) &&
			(cause instanceof PersistenceError || isPostgresError(cause))
		) {
			const direct = mapDatabaseError(cause);

			if (
				[
					'DATABASE_UNIQUE_CONSTRAINT',
					'DATABASE_RELATED_RECORD_CONSTRAINT',
					'DATABASE_NOT_NULL_CONSTRAINT',
					'DATABASE_CHECK_CONSTRAINT',
					'DATABASE_INVALID_CHARACTER',
					'DATABASE_INVALID_DATA',
				].includes(direct.code)
			) {
				failure = direct;
			}
		}
	}

	switch (failure.code) {
		case 'DATABASE_POST_COMMIT_FAILED':
			if (failure.data === 'committed') {
				// A mixed failure must retain the full committed-work diagnostic.
				const failed = failure.failedObservers;

				if (failed?.length === 1 && failed[0]?.cause instanceof MailDeliveryUnavailableError) {
					return new MailDeliveryHttpError(failed[0].cause);
				}

				return preserveCause(
					new InternalServerError(failure.message, {
						code: failure.code,
						data: 'committed',
						retryable: false,
					}),
					error,
				);
			}

			return preserveCause(new InternalServerError(failure.message), error);
		case 'DATABASE_UNIQUE_CONSTRAINT':
		case 'DATABASE_TRANSACTION_ROLLBACK_ONLY':
			return preserveCause(new ConflictError(failure.message), error);
		case 'DATABASE_RELATED_RECORD_CONSTRAINT':
			return preserveCause(new UnprocessableEntityError(failure.message), error);
		case 'DATABASE_NOT_NULL_CONSTRAINT':
		case 'DATABASE_CHECK_CONSTRAINT':
		case 'DATABASE_INVALID_CHARACTER':
		case 'DATABASE_INVALID_DATA':
			return preserveCause(new BadRequestError(failure.message), error);
		case 'DATABASE_UNAVAILABLE':
			return preserveCause(new HttpError(503, failure.message), error);
		default:
			return preserveCause(new InternalServerError(), error);
	}
}

export { mapDatabaseHttpError };
