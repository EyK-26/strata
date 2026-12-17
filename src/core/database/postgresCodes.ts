// Bun SQL transport codes (names from the Bun binary in `.bun-version`). Each is a fixed
// constant and safe for redacted diagnostics. Never forward the server's message or detail.
export const postgresServerError = 'ERR_POSTGRES_SERVER_ERROR';

/** Connecting, keeping and interrupting a connection. */
export const postgresConnectionCodes = Object.freeze([
	'ERR_POSTGRES_CONNECTION_CLOSED',
	'ERR_POSTGRES_CONNECTION_FAILED',
	'ERR_POSTGRES_CONNECTION_REFUSED',
	'ERR_POSTGRES_CONNECTION_TIMEOUT',
	'ERR_POSTGRES_IDLE_TIMEOUT',
	'ERR_POSTGRES_LIFETIME_TIMEOUT',
	'ERR_POSTGRES_QUERY_CANCELLED',
]);

/** Client-side authentication failures. A rejected password arrives as a server error. */
export const postgresAuthenticationCodes = Object.freeze([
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
export const postgresTlsCodes = Object.freeze([
	'ERR_POSTGRES_TLS_NOT_AVAILABLE',
	'ERR_POSTGRES_TLS_UPGRADE_FAILED',
]);

export const postgresTransportCodes = Object.freeze([
	postgresServerError,
	...postgresConnectionCodes,
	...postgresAuthenticationCodes,
	...postgresTlsCodes,
]);
