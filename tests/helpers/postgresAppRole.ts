import {
	type LivePostgresRole,
	POSTGRES_RUNTIME_ROLE_SQL,
	postgresAppRoleSql,
} from '#core/tenant/enableTenantRls';
import type { PostgresSql } from '#core/tenant/postgresAppRole';

/** Create the restricted role and its grants on the connection's database, as provisioning does. */
export async function ensurePostgresAppRole(
	sql: PostgresSql,
	options: Parameters<typeof postgresAppRoleSql>[0],
): Promise<void> {
	await sql.unsafe(postgresAppRoleSql(options));
}

/** The row the startup check reads about the connected role. */
export async function inspectCurrentPostgresRole(
	sql: PostgresSql,
): Promise<LivePostgresRole | null> {
	const rows = await sql.unsafe<LivePostgresRole>(POSTGRES_RUNTIME_ROLE_SQL);

	return rows[0] ?? null;
}
