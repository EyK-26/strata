// Bun RedisClient transport codes (names from the Bun binary in `.bun-version`). Each is a
// fixed constant and safe for redacted diagnostics.

/** Connecting and keeping a connection. */
const redisConnectionCodes = Object.freeze([
	'ERR_REDIS_CONNECTION_CLOSED',
	'ERR_REDIS_CONNECTION_TIMEOUT',
	'ERR_REDIS_IDLE_TIMEOUT',
]);

/** Rejected or malformed credentials and database selection. */
const redisAuthenticationCodes = Object.freeze([
	'ERR_REDIS_AUTHENTICATION_FAILED',
	'ERR_REDIS_INVALID_DATABASE',
	'ERR_REDIS_INVALID_PASSWORD',
	'ERR_REDIS_INVALID_USERNAME',
]);

/** TLS negotiation. */
const redisTlsCodes = Object.freeze([
	'ERR_REDIS_TLS_NOT_AVAILABLE',
	'ERR_REDIS_TLS_UPGRADE_FAILED',
]);

/** A queue producer's Redis call that did not finish within QUEUE_COMMAND_TIMEOUT_MS. */
export const queueRedisDeadline = 'ERR_QUEUE_REDIS_DEADLINE';

/** Bun's one code for every error a server replies with. */
export const redisServerError = 'ERR_REDIS_SERVER_ERROR';

/**
 * What a server replies while it cannot do the work, though nothing is wrong with the request: it
 * runs a long script, starts, follows another server, cannot save, or has no memory left.
 */
const temporaryReplies = ['BUSY', 'LOADING', 'MASTERDOWN', 'MISCONF', 'OOM', 'READONLY'];

/** The replies whose first word tells an operator what to look for, and never holds data. */
const namedReplies = new Set([...temporaryReplies, 'NOPERM']);

/** `ERR_REDIS_OOM` and the like for a reply that begins with a named word, or Bun's code. */
export function redisReplyCode(reply: unknown): string {
	const [word = ''] = typeof reply === 'string' ? reply.split(' ', 1) : [];

	return namedReplies.has(word) ? `ERR_REDIS_${word}` : redisServerError;
}

const outageCodes = new Set<unknown>([
	...redisConnectionCodes,
	...temporaryReplies.map(redisReplyCode),
]);

/** Whether Redis is out of reach, or refuses for a time: a worker waits this out. */
export function redisUnavailable(error: unknown): boolean {
	return (
		Error.isError(error) &&
		'code' in error &&
		outageCodes.has(error.code === redisServerError ? redisReplyCode(error.message) : error.code)
	);
}

export const redisTransportCodes = Object.freeze([
	...redisConnectionCodes,
	queueRedisDeadline,
	redisServerError,
	...redisAuthenticationCodes,
	...redisTlsCodes,
]);
