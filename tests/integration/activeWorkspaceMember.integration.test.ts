import { expect, test } from 'bun:test';

import { activeWorkspaceMember } from '@getstrata/bootstrap/membershipService';
import { DB } from '@getstrata/core/database/model';

import { withIsolatedBoundDatabase } from '../helpers/isolatedBoundDatabase';

// Row-level security is exercised by the generated application's HTTP test; this pins the query.
test('only an active membership of the workspace passes, a deactivated account keeping its own', async () => {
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
				for (const member of [10, '10', 13]) {
					expect(await rule(member)).toBeUndefined();
				}

				// Suspended, another workspace's, unknown, and no account id at all.
				for (const other of [
					11,
					12,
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

test('the rule runs one query and leaves the row-level-security identifier alone', async () => {
	await withIsolatedBoundDatabase(
		'member_settings',
		{ definition: { default: 'main' } },
		async (database) => {
			for (const text of [
				'CREATE FUNCTION app_current_tenant_id() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$',
				'CREATE TABLE workspace_memberships(tenant_id integer, user_id integer, role text, status text)',
				"INSERT INTO workspace_memberships VALUES (1, 10, 'member', 'active')",
			]) {
				await database.execute({ text, params: [] });
			}

			await database.transaction(async (transaction) => {
				await transaction.execute({
					text: "SELECT set_config('app.bypass_identifier', 'before', true)",
					params: [],
				});

				// One query is the membership's: there is none left to change a setting with.
				for (const id of [10, 11]) {
					await DB.run(transaction, () =>
						DB.withQueryMetrics(async (metrics) => {
							await activeWorkspaceMember()(id);
							expect(metrics().count).toBe(1);
						}),
					);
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
