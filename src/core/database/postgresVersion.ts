/** PostgreSQL majors Strata is qualified against; any other server is refused before use. */
const SUPPORTED_POSTGRES_MAJORS: readonly number[] = Object.freeze([19]);

/** One round trip that both proves the connection and reports the server version. */
const POSTGRES_SERVER_VERSION_SQL =
	"SELECT current_setting('server_version_num') AS server_version_num";

type PostgresServerVersionRow = { server_version_num: string };

function describeSupportedMajors(): string {
	return SUPPORTED_POSTGRES_MAJORS.map((major) => `PostgreSQL ${major}`).join(' or ');
}

/**
 * Accepts the `server_version_num` setting of a supported major and rejects everything else,
 * including a value that is missing or not a version number.
 */
function assertSupportedPostgresVersion(
	row: { readonly server_version_num?: unknown } | undefined,
): void {
	const raw = row?.server_version_num;

	const text = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';

	if (!/^\d{5,7}$/.test(text)) {
		throw new Error(
			`Strata requires ${describeSupportedMajors()}; the server did not report a readable version.`,
		);
	}

	const major = Math.floor(Number(text) / 10000);

	if (!SUPPORTED_POSTGRES_MAJORS.includes(major)) {
		throw new Error(
			`Strata requires ${describeSupportedMajors()}; the server runs PostgreSQL ${major}.`,
		);
	}
}

export type { PostgresServerVersionRow };
export { assertSupportedPostgresVersion, POSTGRES_SERVER_VERSION_SQL, SUPPORTED_POSTGRES_MAJORS };
