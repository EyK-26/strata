/** A requested record does not exist, independent of its transport. */
class RecordNotFoundError extends Error {
	constructor(message = 'Record not found.') {
		super(message);
		this.name = new.target.name;
	}
}

/** An application value cannot be represented by the ORM's query contract. */
class QueryInputError extends TypeError {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = 'QueryInputError';
	}
}

/** A migration author's explicit instructions for a blocked rollback. */
export class MigrationRollbackError extends Error {}

/** A schema builder feature the selected driver cannot express. */
class UnsupportedSchemaFeatureError extends Error {
	constructor(feature: string, driver: string) {
		super(`${feature} is not supported for the ${driver} driver`);
		this.name = 'UnsupportedSchemaFeatureError';
	}
}

/** Neutral persistence failures. Transport adapters choose response status and shape. */
const PERSISTENCE_MESSAGES = {
	DATABASE_CONFIG_INVALID: 'Database configuration is invalid.',
	DATABASE_CONNECTION_UNKNOWN: 'Database connection is not configured.',
	DATABASE_TRANSACTION_SCOPE: 'Database transaction scope is not active.',
	DATABASE_TRANSACTION_FINISHED: 'Cannot defer work after the transaction callback has finished.',
	DATABASE_UNSUPPORTED_CAPABILITY: 'Database capability is not supported.',
	DATABASE_TRANSACTION_ROLLBACK_ONLY: 'Transaction rolled back after a failed database operation.',
	DATABASE_TRANSACTION_FAILED: 'Database transaction failed.',
	DATABASE_TRANSACTION_UNKNOWN: 'Database transaction outcome is unknown.',
	DATABASE_POST_COMMIT_FAILED: 'Database work failed after commit.',
	DATABASE_UNIQUE_CONSTRAINT: 'A record with these values already exists.',
	DATABASE_RELATED_RECORD_CONSTRAINT: 'Operation conflicts with related records.',
	DATABASE_NOT_NULL_CONSTRAINT: 'Required field is missing.',
	DATABASE_CHECK_CONSTRAINT: 'Value violates a database constraint.',
	DATABASE_INVALID_DATA: 'A value cannot be stored or compared in the requested database format.',
	DATABASE_INVALID_CHARACTER: 'Value contains a character the database cannot store.',
	DATABASE_UNAVAILABLE: 'Database is temporarily unavailable.',
	DATABASE_OPERATION_FAILED: 'Database operation failed.',
} as const;

type PersistenceErrorCode = keyof typeof PERSISTENCE_MESSAGES;

type TransactionDataDisposition = 'not-started' | 'committed' | 'rolled-back' | 'unknown';

type PersistenceResult =
	Readonly<{ ok: true; value: unknown }> | Readonly<{ ok: false; error: unknown }>;

interface PersistenceErrorOptions {
	readonly cause?: unknown;
	readonly data?: TransactionDataDisposition;
	readonly result?: PersistenceResult;
}

class PersistenceError extends Error {
	readonly code: PersistenceErrorCode;
	declare readonly data?: TransactionDataDisposition;
	declare readonly result?: PersistenceResult;
	/** One-based registration of each failed callback (the first entry of a batch) and its original failure. */
	declare readonly failedObservers?: readonly Readonly<{ position: number; cause: unknown }>[];

	constructor(code: PersistenceErrorCode, options: PersistenceErrorOptions = {}) {
		if (!Object.hasOwn(PERSISTENCE_MESSAGES, code)) {
			throw new TypeError('Unknown persistence error code.');
		}

		super(
			PERSISTENCE_MESSAGES[code],
			Object.hasOwn(options, 'cause') ? { cause: options.cause } : undefined,
		);
		this.name = 'PersistenceError';
		this.code = code;
		const data = options.data;

		if (data !== undefined) {
			if (!['not-started', 'committed', 'rolled-back', 'unknown'].includes(data)) {
				throw new TypeError('Invalid transaction data disposition.');
			}

			Object.defineProperty(this, 'data', { value: data, enumerable: true });
		}

		const result = options.result;

		if (result !== undefined) {
			if (
				result === null ||
				typeof result !== 'object' ||
				(Object.getPrototypeOf(result) !== Object.prototype &&
					Object.getPrototypeOf(result) !== null)
			) {
				throw new TypeError('Invalid persistence result observation.');
			}

			const ok = Object.getOwnPropertyDescriptor(result, 'ok');

			if (!ok || !('value' in ok) || typeof ok.value !== 'boolean') {
				throw new TypeError('Invalid persistence result observation.');
			}

			const payload = Object.getOwnPropertyDescriptor(result, ok.value ? 'value' : 'error');

			if (!payload || !('value' in payload)) {
				throw new TypeError('Invalid persistence result observation.');
			}

			Object.defineProperty(this, 'result', {
				value: Object.freeze(
					ok.value ? { ok: true, value: payload.value } : { ok: false, error: payload.value },
				),
				enumerable: false,
			});
		}
	}
}

interface PostgresErrorLike {
	code: string;
	errno?: string | number;
	constraint?: string;
	detail?: string;
	message?: string;
}

type PostgresFailureKind =
	| 'unique'
	| 'foreign-key'
	| 'not-null'
	| 'check'
	/** SQLSTATE 22021: a value holds a character the encoding cannot store, such as U+0000. */
	| 'invalid-character'
	| 'invalid-data'
	| 'serialization'
	| 'deadlock'
	| 'lock-not-available'
	| 'cancelled'
	| 'connection'
	/** SQLSTATE class 28: the server rejected the credentials or the role's login. */
	| 'authentication'
	| 'other';

interface PostgresFailure {
	readonly kind: PostgresFailureKind;
	readonly sqlState?: string;
	/** A transient condition is not permission to replay an ambiguous transaction. */
	readonly transient: boolean;
}

function isPostgresError(error: unknown): error is PostgresErrorLike {
	if (typeof error !== 'object' || error === null) {
		return false;
	}

	const code = Object.getOwnPropertyDescriptor(error, 'code');

	return Boolean(
		code &&
		'value' in code &&
		typeof code.value === 'string' &&
		code.value.startsWith('ERR_POSTGRES_'),
	);
}

function getPostgresSqlState(error: PostgresErrorLike): string | undefined {
	const errno = Object.getOwnPropertyDescriptor(error, 'errno');

	const value = errno && 'value' in errno ? errno.value : undefined;

	if (typeof value === 'string' && /^[0-9A-Z]{5}$/.test(value)) {
		return value;
	}

	if (typeof value === 'number' && Number.isInteger(value) && value >= 10000 && value <= 99999) {
		return String(value);
	}

	return undefined;
}

/** Inspect only native PostgreSQL failures and the framework's own neutral cause wrappers. */
function classifyPostgresFailure(error: unknown): Readonly<PostgresFailure> | null {
	const seen = new Set<unknown>();

	let current = error;

	while (current instanceof PersistenceError) {
		if (seen.has(current) || seen.size >= 32) {
			return null;
		}

		seen.add(current);
		current = Object.getOwnPropertyDescriptor(current, 'cause')?.value;
	}

	if (!isPostgresError(current)) {
		return null;
	}

	const sqlState = getPostgresSqlState(current);

	let kind: PostgresFailureKind;

	switch (sqlState) {
		case '23505':
			kind = 'unique';
			break;
		case '23503':
			kind = 'foreign-key';
			break;
		case '23502':
			kind = 'not-null';
			break;
		case '23514':
			kind = 'check';
			break;
		case '22021':
			kind = 'invalid-character';
			break;
		case '22001': // String data right truncation.
		case '22003': // Numeric value out of range.
		case '22007': // Invalid datetime format.
		case '22008': // Datetime field overflow.
		case '22025': // Invalid escape sequence.
		case '22P02': // Invalid text representation.
		case '22P05': // Untranslatable character.
			kind = 'invalid-data';
			break;
		case '40001':
			kind = 'serialization';
			break;
		case '40P01':
			kind = 'deadlock';
			break;
		case '55P03':
			kind = 'lock-not-available';
			break;
		case '57014':
			kind = 'cancelled';
			break;
		default:
			// Class 28, invalid authorization specification: a rejected password or login.
			if (sqlState?.startsWith('28')) {
				kind = 'authentication';
			} else {
				kind =
					sqlState?.startsWith('08') ||
					['57P01', '57P02', '57P03'].includes(sqlState ?? '') ||
					/^ERR_POSTGRES_CONNECTION_/.test(current.code)
						? 'connection'
						: current.code === 'ERR_POSTGRES_QUERY_CANCELLED'
							? 'cancelled'
							: 'other';
			}
	}

	return Object.freeze({
		kind,
		...(sqlState ? { sqlState } : {}),
		transient: ['serialization', 'deadlock', 'lock-not-available', 'connection'].includes(kind),
	});
}

function driverErrorCode(error: PostgresErrorLike): PersistenceErrorCode {
	switch (classifyPostgresFailure(error)?.kind) {
		case 'unique':
			return 'DATABASE_UNIQUE_CONSTRAINT';
		case 'foreign-key':
			return 'DATABASE_RELATED_RECORD_CONSTRAINT';
		case 'not-null':
			return 'DATABASE_NOT_NULL_CONSTRAINT';
		case 'check':
			return 'DATABASE_CHECK_CONSTRAINT';
		case 'connection':
			return 'DATABASE_UNAVAILABLE';
		case 'invalid-data':
			return 'DATABASE_INVALID_DATA';
		case 'invalid-character':
			return 'DATABASE_INVALID_CHARACTER';
		default:
			return 'DATABASE_OPERATION_FAILED';
	}
}

/** Classify an actual database boundary; raw details remain an opaque, hidden cause. */
function mapDatabaseError(error: unknown): PersistenceError {
	if (error instanceof PersistenceError) {
		return error;
	}

	return new PersistenceError(
		isPostgresError(error) ? driverErrorCode(error) : 'DATABASE_OPERATION_FAILED',
		{ cause: error },
	);
}

/**
 * A boundary's failure under an execution signal: work the signal itself stopped rejects with its
 * reason, as the web platform does, and every other failure is classified.
 */
function databaseFailure(error: unknown, signal: AbortSignal): unknown {
	return signal.aborted && error === signal.reason ? error : mapDatabaseError(error);
}

/** Generic operation wrappers preserve unrelated domain errors without knowing HTTP. */
async function withDatabaseErrorHandling<TValue>(
	operation: () => Promise<TValue>,
): Promise<TValue> {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof PersistenceError || isPostgresError(error)) {
			throw mapDatabaseError(error);
		}

		throw error;
	}
}

function isUniqueConstraintError(error: unknown): boolean {
	if (error instanceof PersistenceError) {
		return error.code === 'DATABASE_UNIQUE_CONSTRAINT';
	}

	if (!isPostgresError(error)) {
		return false;
	}

	return classifyPostgresFailure(error)?.kind === 'unique';
}

interface TransientRetryOptions {
	/** The callback must be safe to repeat, including every external effect it performs. */
	readonly idempotent: true;
	/** Total attempts, including the first; between 1 and 10. */
	readonly maxAttempts?: number;
	/** Delay between attempts; between 0 and 1000 milliseconds. */
	readonly delayMs?: number;
	readonly signal?: AbortSignal;
}

function canRetryPostgresFailure(error: unknown): boolean {
	const seen = new Set<unknown>();

	let current = error;

	let confirmed = false;

	while (current instanceof PersistenceError) {
		if (
			seen.has(current) ||
			seen.size >= 32 ||
			current.data === 'unknown' ||
			current.data === 'committed' ||
			current.code === 'DATABASE_TRANSACTION_UNKNOWN' ||
			current.code === 'DATABASE_POST_COMMIT_FAILED'
		) {
			return false;
		}

		if (current.data === 'not-started' || current.data === 'rolled-back') {
			confirmed = true;
		} else if (current.code.startsWith('DATABASE_TRANSACTION_')) {
			return false;
		}

		seen.add(current);
		current = Object.getOwnPropertyDescriptor(current, 'cause')?.value;
	}

	const failure = classifyPostgresFailure(current);

	return Boolean(failure?.transient && (failure.kind !== 'connection' || confirmed));
}

function waitForRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const abort = () => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', abort);
			reject(signal?.reason);
		};

		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', abort);
			resolve();
		}, delayMs);

		signal?.addEventListener('abort', abort, { once: true });

		if (signal?.aborted) {
			abort();
		}
	});
}

/** Opt-in retry of bounded, idempotent work; never guesses an unknown transaction's outcome. */
async function retryTransient<T>(
	operation: (attempt: number) => T | Promise<T>,
	options: TransientRetryOptions,
): Promise<T> {
	const idempotent = options?.idempotent;

	const maxAttempts = options?.maxAttempts ?? 3;

	const delayMs = options?.delayMs ?? 25;

	const signal = options?.signal;

	if (
		typeof operation !== 'function' ||
		idempotent !== true ||
		!Number.isInteger(maxAttempts) ||
		maxAttempts < 1 ||
		maxAttempts > 10 ||
		!Number.isInteger(delayMs) ||
		delayMs < 0 ||
		delayMs > 1000 ||
		(signal !== undefined && !(signal instanceof AbortSignal))
	) {
		throw new TypeError(
			'Transient retries require idempotent work, 1–10 attempts and a 0–1000ms delay.',
		);
	}

	for (let attempt = 1; ; attempt++) {
		signal?.throwIfAborted();

		try {
			return await operation(attempt);
		} catch (error) {
			if (attempt >= maxAttempts || !canRetryPostgresFailure(error)) {
				throw error;
			}

			if (delayMs > 0) {
				await waitForRetry(delayMs, signal);
			}
		}
	}
}

export type {
	PersistenceErrorCode,
	PersistenceErrorOptions,
	PersistenceResult,
	PostgresFailure,
	PostgresFailureKind,
	TransactionDataDisposition,
	TransientRetryOptions,
};
export {
	databaseFailure,
	canRetryPostgresFailure,
	classifyPostgresFailure,
	isPostgresError,
	isUniqueConstraintError,
	mapDatabaseError,
	PersistenceError,
	QueryInputError,
	RecordNotFoundError,
	retryTransient,
	UnsupportedSchemaFeatureError,
	withDatabaseErrorHandling,
};
