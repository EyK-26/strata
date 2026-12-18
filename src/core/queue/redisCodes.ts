// Bun RedisClient transport codes (names from the Bun binary in `.bun-version`). Each is a
// fixed constant and safe for redacted diagnostics.
export const redisConnectionClosed = 'ERR_REDIS_CONNECTION_CLOSED';

/** Connecting and keeping a connection. */
export const redisConnectionCodes = Object.freeze([
	redisConnectionClosed,
	'ERR_REDIS_CONNECTION_TIMEOUT',
	'ERR_REDIS_IDLE_TIMEOUT',
]);

/** Rejected or malformed credentials and database selection. */
export const redisAuthenticationCodes = Object.freeze([
	'ERR_REDIS_AUTHENTICATION_FAILED',
	'ERR_REDIS_INVALID_DATABASE',
	'ERR_REDIS_INVALID_PASSWORD',
	'ERR_REDIS_INVALID_USERNAME',
]);

/** TLS negotiation. */
export const redisTlsCodes = Object.freeze([
	'ERR_REDIS_TLS_NOT_AVAILABLE',
	'ERR_REDIS_TLS_UPGRADE_FAILED',
]);

/** A queue producer's Redis call that did not finish within QUEUE_COMMAND_TIMEOUT_MS. */
export const queueRedisDeadline = 'ERR_QUEUE_REDIS_DEADLINE';

export const redisTransportCodes = Object.freeze([
	...redisConnectionCodes,
	queueRedisDeadline,
	...redisAuthenticationCodes,
	...redisTlsCodes,
]);
