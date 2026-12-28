import {
	classifyPostgresFailure,
	connectionPoolExhausted,
	databaseUnavailable,
	isPostgresError,
	mapDatabaseError,
	PersistenceError,
	QueryInputError,
} from '../database/errors';
import {
	defaultIndexBaseName,
	indexIdentifier,
} from '../database/schema/grammars/compileStatements';
import {
	BadRequestError,
	ConflictError,
	HttpError,
	InternalServerError,
	ServiceUnavailableError,
	toHttpError,
	UnprocessableEntityError,
	ValidationError,
} from '../errors/http';

function preserveCause(mapped: HttpError, cause: unknown): HttpError {
	Object.defineProperty(mapped, 'cause', { value: cause, writable: true, configurable: true });

	return mapped;
}

/** Whether a failure left work stored, or cannot tell. A transaction answers for what it holds. */
function mayBeStored(error: unknown): boolean {
	if (error instanceof AggregateError) {
		return error.errors.some(mayBeStored);
	}

	return (
		error instanceof PersistenceError &&
		(error.data === 'committed' ||
			error.data === 'unknown' ||
			error.code === 'DATABASE_POST_COMMIT_FAILED')
	);
}

/** The answer when only a missing database failed the request, alone or several times at once. */
function unavailableDatabase(error: unknown): HttpError | undefined {
	// The first question also bounds the tree that the second one walks.
	if (!databaseUnavailable(error) || mayBeStored(error)) {
		return undefined;
	}

	const { message } = new PersistenceError('DATABASE_UNAVAILABLE');

	// A lone statement may have been stored before its connection was lost: only what was never sent
	// is offered for a retry.
	return connectionPoolExhausted(error)
		? new ServiceUnavailableError(message)
		: new HttpError(503, message);
}

/** Transport-only status mapping; persistence never imports response classes. */
function mapDatabaseHttpError(error: unknown): HttpError {
	const existing = toHttpError(error);

	if (existing) {
		return existing;
	}

	const unavailable = unavailableDatabase(error);

	if (unavailable) {
		return preserveCause(unavailable, error);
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
				return preserveCause(
					// The write is stored: a client must not send it again.
					new InternalServerError(failure.message, 'write_committed', {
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
			// The column the message names is for the author, not for the client.
			return preserveCause(new BadRequestError(new PersistenceError(failure.code).message), error);
		case 'DATABASE_CHECK_CONSTRAINT':
		case 'DATABASE_INVALID_CHARACTER':
		case 'DATABASE_INVALID_DATA':
			return preserveCause(new BadRequestError(failure.message), error);
		default:
			return preserveCause(new InternalServerError(), error);
	}
}

/** The column of the isolation every workspace-scoped unique constraint starts with. */
const WORKSPACE_COLUMN = 'workspace_id';

function textProperty(value: object, name: string): string | undefined {
	const property: unknown = Object.getOwnPropertyDescriptor(value, name)?.value;

	return typeof property === 'string' ? property : undefined;
}

/**
 * The one field among `fields` that the violated constraint covers. PostgreSQL names the
 * columns in `detail`, except under row-level security, where only the constraint's name is
 * left: the default name of a unique constraint or index over that column.
 */
function violatedField(
	failure: object,
	fields: Iterable<string>,
	table: string | undefined,
): string | undefined {
	const violated = textProperty(failure, 'table');

	// A column of the same name in another table than the route's model is not the field that was sent.
	if (violated === undefined || (table !== undefined && violated !== table)) {
		return undefined;
	}

	const columns = /^Key \((.+?)\)=/.exec(textProperty(failure, 'detail') ?? '')?.[1];

	const candidates = [...fields];

	if (columns) {
		const own = columns
			.split(', ')
			.map((column) => column.replace(/^"(.*)"$/, '$1'))
			.filter((column) => column !== WORKSPACE_COLUMN);

		return own.length === 1 ? candidates.find((field) => field === own[0]) : undefined;
	}

	const constraint = textProperty(failure, 'constraint');

	const matches = candidates.filter((field) =>
		[[field], [WORKSPACE_COLUMN, field]].some(
			(covered) =>
				constraint === `${violated}_${covered.join('_')}_key` ||
				constraint === indexIdentifier(defaultIndexBaseName(violated, covered, 'unique')),
		),
	);

	return matches.length === 1 ? matches[0] : undefined;
}

/**
 * A unique violation that no validation rule caught, as the refusal of the input field it
 * belongs to. `table` is that of the route's model. Anything else, a write that did commit
 * included, is left to the caller.
 */
function uniqueFieldError(
	error: unknown,
	fields: Iterable<string>,
	table: string | undefined,
): ValidationError | undefined {
	if (!(error instanceof PersistenceError) && !isPostgresError(error)) {
		return undefined;
	}

	if (!(mapDatabaseHttpError(error) instanceof ConflictError)) {
		return undefined;
	}

	let failure: unknown = error;

	for (let depth = 0; depth < 32 && failure instanceof PersistenceError; depth += 1) {
		failure = Object.getOwnPropertyDescriptor(failure, 'cause')?.value;
	}

	if (!isPostgresError(failure) || classifyPostgresFailure(failure)?.kind !== 'unique') {
		return undefined;
	}

	const field = violatedField(failure, fields, table);

	return field === undefined
		? undefined
		: new ValidationError('The given data was invalid.', {
				[field]: ['The value is already in use.'],
			});
}

export { mapDatabaseHttpError, uniqueFieldError };
