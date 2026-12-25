import { expect, test } from 'bun:test';

import { createAccountSchemaMigration } from '@getstrata/bootstrap/auth/accountSchema';
import { activeWorkspaceMember } from '@getstrata/bootstrap/membershipService';
import { DB } from '@getstrata/core/database/model';

import { withIsolatedBoundDatabase } from '../helpers/isolatedBoundDatabase';

test('only an active account with an active membership of the workspace passes', async () => {
	await withIsolatedBoundDatabase(
		'workspace_member',
		{ definition: { default: 'main' } },
		async (database) => {
			for (const text of [
				'CREATE FUNCTION app_current_tenant_id() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$',
				'CREATE TABLE users(id integer PRIMARY KEY, is_active boolean)',
				'CREATE TABLE workspace_memberships(tenant_id integer, user_id integer, role text, status text)',
				'INSERT INTO users VALUES (10, true), (11, true), (12, true), (13, false)',
				"INSERT INTO workspace_memberships VALUES (1, 10, 'member', 'active'), (1, 11, 'member', 'suspended'), (2, 12, 'member', 'active'), (1, 13, 'member', 'active')",
			]) {
				await database.execute({ text, params: [] });
			}

			const rule = activeWorkspaceMember('Not a member.');

			await DB.run(database, async () => {
				for (const member of [10, '10']) {
					expect(await rule(member)).toBeUndefined();
				}

				// Suspended, another workspace's, deactivated, unknown, and no account id at all.
				for (const other of [
					11,
					12,
					13,
					14,
					'abc',
					'9999999999',
					9_999_999_999,
					1.5,
					-10,
					0,
					'10abc',
					'5b1f8a52-0c6e-4f0e-9a53-6f4f5a2b7c11',
					[10],
					{},
					null,
				]) {
					expect(await rule(other)).toBe('Not a member.');
				}
			});
		},
	);
});

test('the rule puts the row-level-security identifier back', async () => {
	await withIsolatedBoundDatabase(
		'member_settings',
		{ definition: { default: 'main' } },
		async (database) => {
			for (const text of [
				'CREATE FUNCTION app_current_tenant_id() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$',
				'CREATE TABLE users(id integer PRIMARY KEY, is_active boolean)',
				'CREATE TABLE workspace_memberships(tenant_id integer, user_id integer, role text, status text)',
				'INSERT INTO users VALUES (10, true)',
				"INSERT INTO workspace_memberships VALUES (1, 10, 'member', 'active')",
			]) {
				await database.execute({ text, params: [] });
			}

			await database.transaction(async (transaction) => {
				await transaction.execute({
					text: "SELECT set_config('app.bypass_identifier', 'before', true)",
					params: [],
				});

				// A member, whose account is read under its id, and an id that names none.
				for (const id of [10, 11]) {
					await DB.run(transaction, () => activeWorkspaceMember()(id));
				}

				const [setting] = await transaction.execute<{ value: string }>({
					text: "SELECT current_setting('app.bypass_identifier', true) AS value",
					params: [],
				});

				expect(setting?.value).toBe('before');
			});
		},
	);
});

test('row-level security shows the rule a member whose home is another workspace', async () => {
	await withIsolatedBoundDatabase(
		'member_rls',
		{ definition: { default: 'main' } },
		async (database) => {
			const role = `member_probe_${crypto.randomUUID().replaceAll('-', '')}`;

			const run = (text: string) => database.execute({ text, params: [] });

			const users = [
				[10, 1, true],
				[11, 1, false],
				[20, 2, true],
				[21, 2, false],
			] as const;

			await database.transaction((transaction) =>
				createAccountSchemaMigration('0002', { rls: true }).up({
					unsafe: async <T>(text: string) =>
						[...(await transaction.execute({ text, params: [] }))] as T[],
				}),
			);
			await run("INSERT INTO tenant (id, slug) VALUES (1, 'one'), (2, 'two')");

			for (const [id, home, active] of users) {
				await run(`INSERT INTO users (id, tenant_id, name, email, email_lookup, password, is_active)
					VALUES (${id}, ${home}, 'n', 'e${id}', 'l${id}', 'p', ${active})`);
				await run(`INSERT INTO workspace_memberships VALUES (1, ${id}, 'member', 'active')`);
			}

			await run(`CREATE ROLE ${role}`);

			try {
				await run(`GRANT SELECT ON users, workspace_memberships TO ${role}`);
				await database.transaction(async (transaction) => {
					await transaction.execute({ text: `SET LOCAL ROLE ${role}`, params: [] });
					await transaction.execute({
						text: "SELECT set_config('app.tenant_id', '1', true)",
						params: [],
					});

					const passed: number[] = [];

					for (const [id] of users) {
						if ((await DB.run(transaction, () => activeWorkspaceMember()(id))) === undefined) {
							passed.push(id);
						}
					}

					expect(passed).toEqual([10, 20]);
				});
			} finally {
				await run(`DROP OWNED BY ${role}`);
				await run(`DROP ROLE ${role}`);
			}
		},
	);
});
