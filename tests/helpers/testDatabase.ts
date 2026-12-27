/** A database of its own for the test harness, with the logins provisioning would give it. */
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';

/**
 * An owner that migrates and is no superuser, a restricted runtime login and an operations login
 * that bypasses row-level security. The migrations grant the runtime its tables.
 */
export function testDatabase(label: string) {
	const suffix = crypto.randomUUID().slice(0, 8);

	const name = `strata_${label}_test_${suffix}`;

	const owner = `strata_${label}_owner_${suffix}`;

	const runtime = `strata_${label}_app_${suffix}`;

	const operations = `strata_${label}_ops_${suffix}`;

	const password = `Harness-${crypto.randomUUID()}`;

	const server = new URL(process.env.MIGRATION_DATABASE_URL ?? '');

	const url = (role: string) => {
		const target = new URL(server);

		target.username = role;
		target.password = password;
		target.pathname = `/${name}`;

		return target.href;
	};

	const administer = async (target: string, statements: readonly string[]) => {
		const sql = new SQL({ ...postgresUrlOptions(target), max: 1 });

		try {
			for (const statement of statements) {
				await sql.unsafe(statement);
			}
		} finally {
			await sql.close();
		}
	};

	return {
		server,
		urls: {
			TEST_DATABASE_URL: url(runtime),
			TEST_MIGRATION_DATABASE_URL: url(owner),
			TEST_OPERATIONS_DATABASE_URL: url(operations),
		},
		async create() {
			await administer(server.href, [
				`CREATE ROLE ${owner} LOGIN CREATEDB PASSWORD '${password}'`,
				`CREATE ROLE ${runtime} LOGIN PASSWORD '${password}'`,
				`CREATE ROLE ${operations} LOGIN BYPASSRLS PASSWORD '${password}'`,
				`CREATE DATABASE ${name} OWNER ${owner}`,
			]);
			await administer(url(owner), [
				`GRANT USAGE ON SCHEMA public TO ${runtime}, ${operations}`,
				`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${operations}`,
				`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${operations}`,
			]);
		},
		/** Also drops the copies the harness made of the database. */
		async drop() {
			const sql = new SQL({ ...postgresUrlOptions(server.href), max: 1 });

			try {
				const copies = await sql.unsafe<{ datname: string }[]>(
					'SELECT datname FROM pg_database WHERE starts_with(datname, $1)',
					[name],
				);

				for (const { datname } of copies) {
					await sql.unsafe(`DROP DATABASE IF EXISTS ${datname} WITH (FORCE)`);
				}
			} finally {
				await sql.close();
			}

			await administer(server.href, [
				`DROP ROLE IF EXISTS ${runtime}`,
				`DROP ROLE IF EXISTS ${operations}`,
				`DROP ROLE IF EXISTS ${owner}`,
			]);
		},
	};
}
