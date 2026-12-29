/** What a killed test run leaves on the server is dropped by a later one, and nothing else is. */
import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { dropAbandonedPostgres } from '../helpers/isolatedPostgres';

test('databases, copies and logins of an exited process are dropped, and no other', async () => {
	// It runs until its leftovers are complete: a test beside this one sweeps the same server.
	const creator = Bun.spawn(['sleep', '60']);

	const random = () => crypto.randomUUID().replaceAll('-', '').slice(0, 12);

	const dead = `strata_sweep_${creator.pid}_${random()}`;

	const alive = `strata_sweep_${process.pid}_${random()}`;

	// Names without a process id, however much they look like a fixture's.
	const other = `strata_sweep_${random()}`;

	const databases = {
		dropped: [`${dead}_test`, `${dead}_test_w0`],
		kept: [`${alive}_test`, `${alive}_test_w0`, `${other}_test`],
	};

	const logins = { dropped: [`${dead}_login`], kept: [`${alive}_login`, `${other}_login`] };

	const url = new URL(process.env.MIGRATION_DATABASE_URL ?? '');

	url.pathname = '/postgres';
	const sql = new SQL({ ...postgresUrlOptions(url.href), max: 1 });

	const present = async () => {
		const rows: Array<{ name: string }> = await sql.unsafe(
			'SELECT datname AS name FROM pg_database UNION ALL SELECT rolname FROM pg_roles',
		);

		const names = new Set(rows.map((row) => row.name));

		return [
			...[...databases.dropped, ...databases.kept],
			...[...logins.dropped, ...logins.kept],
		].filter((name) => names.has(name));
	};

	try {
		for (const login of [...logins.dropped, ...logins.kept]) {
			await sql.unsafe(`CREATE ROLE ${login} LOGIN`);
		}

		for (const database of [...databases.dropped, ...databases.kept]) {
			await sql.unsafe(`CREATE DATABASE ${database} TEMPLATE template0`);
		}

		// A right in the database that goes with it does not keep its login.
		await sql.unsafe(`GRANT CONNECT ON DATABASE ${dead}_test TO ${dead}_login`);

		creator.kill();
		await creator.exited;
		await dropAbandonedPostgres();

		expect(await present()).toEqual([...databases.kept, ...logins.kept]);
	} finally {
		creator.kill();

		for (const database of [...databases.dropped, ...databases.kept]) {
			await sql.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
		}

		for (const login of [...logins.dropped, ...logins.kept]) {
			await sql.unsafe(`DROP ROLE IF EXISTS ${login}`);
		}

		await sql.close();
	}
});
