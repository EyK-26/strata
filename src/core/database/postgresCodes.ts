// Bun SQL transport codes (names from the Bun binary in `.bun-version`). Each is a fixed
// constant and safe for redacted diagnostics. Never forward the server's message or detail.
export const postgresServerError = 'ERR_POSTGRES_SERVER_ERROR';

/**
 * Not a Bun code: the diagnostic the framework reports for a server error of SQLSTATE class 28
 * (invalid authorization specification), such as a rejected password (28P01) or a role that
 * may not connect (28000). Bun reports both as `ERR_POSTGRES_SERVER_ERROR`.
 */
const postgresAuthenticationFailed = 'ERR_POSTGRES_AUTHENTICATION_FAILED';

/** Not a Bun code either: the framework's pool had no free or new connection to give in time. */
export const postgresPoolTimeout = 'ERR_POSTGRES_POOL_TIMEOUT';

/** What the log calls a server error, by its SQLSTATE: Bun has one code for all of them. */
export function postgresServerErrorCode(sqlState: unknown): string {
	if (typeof sqlState === 'string' && /^28[0-9A-Z]{3}$/.test(sqlState)) {
		return postgresAuthenticationFailed;
	}

	switch (sqlState) {
		case '42501':
			return 'ERR_POSTGRES_INSUFFICIENT_PRIVILEGE';
		case '53300':
			return 'ERR_POSTGRES_TOO_MANY_CONNECTIONS';
		default:
			return postgresServerError;
	}
}

/** Connecting, keeping and interrupting a connection. */
const postgresConnectionCodes = Object.freeze([
	'ERR_POSTGRES_CONNECTION_CLOSED',
	'ERR_POSTGRES_CONNECTION_FAILED',
	'ERR_POSTGRES_CONNECTION_REFUSED',
	'ERR_POSTGRES_CONNECTION_TIMEOUT',
	'ERR_POSTGRES_IDLE_TIMEOUT',
	'ERR_POSTGRES_LIFETIME_TIMEOUT',
	'ERR_POSTGRES_QUERY_CANCELLED',
]);

/** Authentication failures: the server's class 28 replies, then Bun's client-side checks. */
const postgresAuthenticationCodes = Object.freeze([
	postgresAuthenticationFailed,
	'ERR_POSTGRES_AUTHENTICATION_FAILED_PBKDF2',
	'ERR_POSTGRES_CHANNEL_BINDING_FAILED',
	'ERR_POSTGRES_CHANNEL_BINDING_REQUIRED',
	'ERR_POSTGRES_INVALID_SERVER_KEY',
	'ERR_POSTGRES_INVALID_SERVER_SIGNATURE',
	'ERR_POSTGRES_SASL_ITERATION_COUNT_OUT_OF_RANGE',
	'ERR_POSTGRES_SASL_NO_KNOWN_MECHANISM',
	'ERR_POSTGRES_SASL_SIGNATURE_INVALID_BASE64',
	'ERR_POSTGRES_SASL_SIGNATURE_MISMATCH',
	'ERR_POSTGRES_UNKNOWN_AUTHENTICATION_METHOD',
	'ERR_POSTGRES_UNSUPPORTED_AUTHENTICATION_METHOD',
]);

/** TLS negotiation: the server refused SSL, or the upgrade failed. */
const postgresTlsCodes = Object.freeze([
	'ERR_POSTGRES_TLS_NOT_AVAILABLE',
	'ERR_POSTGRES_TLS_UPGRADE_FAILED',
]);

export const postgresTransportCodes = Object.freeze([
	postgresServerError,
	postgresPoolTimeout,
	...postgresConnectionCodes,
	...postgresAuthenticationCodes,
	...postgresTlsCodes,
]);
