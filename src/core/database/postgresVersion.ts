/**
 * Oldest PostgreSQL major Strata is qualified against. Every later minor, patch and major is
 * accepted; an older server is refused before use.
 */
const MINIMUM_POSTGRES_MAJOR = 19;

/** One round trip that both proves the connection and reports the server version. */
const POSTGRES_SERVER_VERSION_SQL =
	"SELECT current_setting('server_version_num') AS server_version_num";

type PostgresServerVersionRow = { server_version_num: string };

const REQUIREMENT = `Strata requires PostgreSQL ${MINIMUM_POSTGRES_MAJOR} or newer`;

/**
 * Accepts the `server_version_num` setting of PostgreSQL 19 or any later release and rejects
 * everything else, including a value that is missing or not a version number.
 */
function assertSupportedPostgresVersion(
	row: { readonly server_version_num?: unknown } | undefined,
): void {
	const raw = row?.server_version_num;

	const text = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';

	if (!/^\d{5,7}$/.test(text)) {
		throw new Error(`${REQUIREMENT}; the server did not report a readable version.`);
	}

	const major = Math.floor(Number(text) / 10000);

	if (major < MINIMUM_POSTGRES_MAJOR) {
		throw new Error(`${REQUIREMENT}; the server runs PostgreSQL ${major}.`);
	}
}

export type { PostgresServerVersionRow };
export { assertSupportedPostgresVersion, MINIMUM_POSTGRES_MAJOR, POSTGRES_SERVER_VERSION_SQL };
