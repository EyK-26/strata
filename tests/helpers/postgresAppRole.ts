import {
	type LivePostgresRole,
	POSTGRES_RUNTIME_ROLE_SQL,
} from '#core/workspace/enableWorkspaceRls';
import {
	grantPostgresAppRolePrivileges,
	postgresAppRoleCreateSql,
	type PostgresSql,
} from '#core/workspace/postgresAppRole';

/** The restricted role and its grants on the connection's database, as `migrate` leaves them. */
export async function ensurePostgresAppRole(
	sql: PostgresSql,
	options: Parameters<typeof postgresAppRoleCreateSql>[0] &
		Parameters<typeof grantPostgresAppRolePrivileges>[1],
): Promise<void> {
	await sql.unsafe(postgresAppRoleCreateSql(options));
	await grantPostgresAppRolePrivileges(sql, options);
}

/** The row the startup check reads about the connected role. */
export async function inspectCurrentPostgresRole(
	sql: PostgresSql,
): Promise<LivePostgresRole | null> {
	const rows = await sql.unsafe<LivePostgresRole>(POSTGRES_RUNTIME_ROLE_SQL);

	return rows[0] ?? null;
}
