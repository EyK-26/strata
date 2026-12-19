import { createBunSqlPool } from '@getstrata/core/database/bunSql';

import { type IsolatedPostgres, withIsolatedPostgres } from './isolatedPostgres';

/** Give migration callbacks a real restricted login distinct from the database owner. */
export function withMigrationPostgres(
	work: (database: IsolatedPostgres & { runtimeUrl: string }) => Promise<void>,
	label: string,
) {
	return withIsolatedPostgres(async (database) => {
		const sql = createBunSqlPool({ url: database.url, max: 1 });

		const runtime = new URL(database.url);

		const role = `migration_runtime_${crypto.randomUUID().replaceAll('-', '')}`;

		runtime.username = role;
		runtime.password = crypto.randomUUID();

		try {
			await sql.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${runtime.password}'`);
			try {
				await work({ ...database, runtimeUrl: runtime.href });
			} finally {
				await sql.unsafe(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
			}
		} finally {
			await sql.close();
		}
	}, label);
}
