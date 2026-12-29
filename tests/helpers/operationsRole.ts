import assert from 'node:assert/strict';

import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';

import { loginName } from './isolatedPostgres';

function identifier(value: string): string {
	return `"${value.replaceAll('"', '""')}"`;
}

/** A fixture-only operations login. Drop it after dropping its target database. */
export async function createOperationsRole(
	migrationUrl: string,
): Promise<{ url: string; role: string; drop(): Promise<void> }> {
	const url = new URL(migrationUrl);

	assert.ok(['postgres:', 'postgresql:'].includes(url.protocol));
	const database = decodeURIComponent(url.pathname.slice(1));

	assert.ok(database, 'An explicit fixture database is required');
	const migrationRole = identifier(decodeURIComponent(url.username));

	const role = loginName('ops');

	const password = crypto.randomUUID().replaceAll('-', '');

	const controlUrl = new URL(migrationUrl);

	controlUrl.pathname = '/postgres';
	let dropped: Promise<void> | undefined;

	const drop = () =>
		(dropped ??= (async () => {
			const control = new SQL({ ...postgresUrlOptions(controlUrl.href), max: 1 });

			try {
				await control.unsafe(`DROP ROLE IF EXISTS ${role}`);
			} finally {
				await control.close();
			}
		})());

	const target = new SQL({ ...postgresUrlOptions(migrationUrl), max: 1 });

	try {
		// In one transaction: a statement that fails leaves no login behind.
		await target.begin(async (transaction) => {
			for (const text of [
				`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT BYPASSRLS`,
				`GRANT CONNECT ON DATABASE ${identifier(database)} TO ${role}`,
				`GRANT USAGE ON SCHEMA public TO ${role}`,
				`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`,
				`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`,
				`ALTER DEFAULT PRIVILEGES FOR ROLE ${migrationRole} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role}`,
				`ALTER DEFAULT PRIVILEGES FOR ROLE ${migrationRole} IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${role}`,
			]) {
				await transaction.unsafe(text);
			}
		});
	} finally {
		await target.close();
	}
	url.username = role;
	url.password = password;

	return { url: url.href, role, drop };
}
