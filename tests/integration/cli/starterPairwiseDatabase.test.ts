import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { postgresAdminTest } from '../../helpers/infrastructure';
import {
	createStarterPairwiseDatabase,
	starterLocalFixtureUrl,
} from '../../helpers/starterPairwiseDatabase';

test('qualification accepts only loopback fixture URLs with the selected protocol', () => {
	for (const host of ['localhost', '127.0.0.1', '[::1]']) {
		expect(
			starterLocalFixtureUrl(`postgres://fixture@${host}:5432/owned`, ['postgres:']).hostname,
		).toBe(host);
	}

	for (const value of [
		undefined,
		'postgres://fixture@db.example.com/owned',
		'postgres://fixture@10.0.0.1/owned',
		'https://localhost/owned',
	]) {
		expect(() => starterLocalFixtureUrl(value, ['postgres:'])).toThrow();
	}

	expect(starterLocalFixtureUrl('redis://localhost:6379', ['redis:']).hostname).toBe('localhost');
});

postgresAdminTest(
	'RLS pairwise fixtures own a distinct operations login and migration default grants',
	async () => {
		const fixture = await createStarterPairwiseDatabase('postgres', 'rls');

		expect(fixture.operationsUrl).toBeDefined();

		if (!fixture.operationsUrl) {
			throw new Error('Missing operations fixture');
		}

		const operationsRole = decodeURIComponent(new URL(fixture.operationsUrl).username);

		const runtimeRole = decodeURIComponent(new URL(fixture.runtimeUrl).username);

		const admin = new SQL(postgresUrlOptions(fixture.migrationUrl));

		const operations = new SQL(postgresUrlOptions(fixture.operationsUrl));

		const runtime = new SQL(postgresUrlOptions(fixture.runtimeUrl));

		try {
			const [role] = await operations.unsafe(
				`SELECT current_user AS name,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,rolinherit,rolreplication,
			 (SELECT count(*)::int FROM pg_auth_members WHERE member=r.oid OR roleid=r.oid) AS memberships,
			 EXISTS(SELECT 1 FROM pg_database WHERE datdba=r.oid) AS owns_database
			 FROM pg_roles r WHERE rolname=current_user`,
			);

			expect(role).toEqual({
				name: operationsRole,
				rolsuper: false,
				rolbypassrls: true,
				rolcreatedb: false,
				rolcreaterole: false,
				rolinherit: false,
				rolreplication: false,
				memberships: 0,
				owns_database: false,
			});
			expect(operationsRole).not.toBe(runtimeRole);
			expect(operationsRole).not.toBe(decodeURIComponent(new URL(fixture.migrationUrl).username));
			expect(
				await runtime.unsafe(
					'SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',
				),
			).toEqual([{ rolsuper: false, rolbypassrls: false }]);
			await admin.unsafe('CREATE TABLE operations_fixture(id BIGSERIAL PRIMARY KEY,value TEXT)');
			await admin.unsafe('ALTER TABLE operations_fixture ENABLE ROW LEVEL SECURITY');
			await admin.unsafe('ALTER TABLE operations_fixture FORCE ROW LEVEL SECURITY');
			await admin.unsafe('CREATE POLICY deny_tenant ON operations_fixture USING(false)');
			const [created] = await operations.unsafe(
				"INSERT INTO operations_fixture(value) VALUES ('first') RETURNING id",
			);

			expect(created?.id).toBeDefined();
			await operations.unsafe("UPDATE operations_fixture SET value='second'");
			expect(await operations.unsafe('SELECT value FROM operations_fixture')).toEqual([
				{ value: 'second' },
			]);
			await operations.unsafe('DELETE FROM operations_fixture');
			expect(await operations.unsafe('SELECT value FROM operations_fixture')).toEqual([]);
			const [privileges] = await operations.unsafe(
				`SELECT has_table_privilege(current_user,'operations_fixture','TRUNCATE') AS truncate,
			 has_table_privilege(current_user,'operations_fixture','TRIGGER') AS trigger,
			 has_table_privilege(current_user,'operations_fixture','REFERENCES') AS references,
			 EXISTS(SELECT 1 FROM pg_class WHERE relowner=(SELECT oid FROM pg_roles WHERE rolname=current_user)) AS owns_relation`,
			);

			expect(privileges).toEqual({
				truncate: false,
				trigger: false,
				references: false,
				owns_relation: false,
			});
		} finally {
			try {
				await Promise.all([admin.close(), operations.close(), runtime.close()]);
			} finally {
				await fixture.close();
			}
		}
		const migrationUrl = process.env.MIGRATION_DATABASE_URL;

		if (!migrationUrl) {
			throw new Error('Missing administrator fixture');
		}

		const control = new SQL(postgresUrlOptions(migrationUrl));

		try {
			expect(
				await control.unsafe('SELECT rolname FROM pg_roles WHERE rolname=$1', [operationsRole]),
			).toEqual([]);
		} finally {
			await control.close();
		}
	},
);
