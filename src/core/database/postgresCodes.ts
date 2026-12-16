// Bun SQL transport code. Never forward the server's message or detail.
export const postgresServerError = 'ERR_POSTGRES_SERVER_ERROR';

export const postgresTransportCodes = Object.freeze([
	postgresServerError,
	'ERR_POSTGRES_CONNECTION_CLOSED',
	'ERR_POSTGRES_CONNECTION_FAILED',
	'ERR_POSTGRES_CONNECTION_REFUSED',
	'ERR_POSTGRES_CONNECTION_TIMEOUT',
	'ERR_POSTGRES_IDLE_TIMEOUT',
	'ERR_POSTGRES_LIFETIME_TIMEOUT',
	'ERR_POSTGRES_QUERY_CANCELLED',
]);
