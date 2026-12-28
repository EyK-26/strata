import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { createOutboxMigration } from '../../src/core/events/outbox/migration';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { isolateTablesSql } from '../helpers/workspaceTables';

test('a restricted request role cannot expand workspace visibility with the blanket bypass setting', () =>
	withIsolatedPostgres(async (database) => {
		const admin = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await admin.unsafe(
				'CREATE TABLE notes (id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL)',
			);
			await admin.unsafe(isolateTablesSql('notes'));
			await createOutboxMigration('workspace-policy-probe', { rls: true }).up(admin);
			await admin.unsafe('INSERT INTO notes VALUES (1, 10), (2, 20)');
			await admin.unsafe(`
				INSERT INTO strata_outbox_event
					(id, name, version, workspace_id, payload, created_at, publication_token)
				VALUES ('own', 'test', 1, 10, '{}', 0, 'publication-a'),
					('foreign', 'test', 1, 20, '{}', 0, 'publication-b'),
					('global', 'test', 1, NULL, '{}', 0, 'publication-c')
			`);
			await admin.unsafe(`
				INSERT INTO strata_outbox_delivery
					(event_id, listener_name, status, max_attempts, available_at)
				SELECT id, 'test', 'pending', 3, 0 FROM strata_outbox_event
			`);
			await admin.unsafe(
				'GRANT SELECT, INSERT, UPDATE ON notes, strata_outbox_event, strata_outbox_delivery TO strata_app',
			);

			await admin.unsafe("SET app.bypass_rls = 'true'");
			await admin.begin(async (request) => {
				await request.unsafe('SET LOCAL ROLE strata_app');
				expect(await request.unsafe('SELECT id FROM notes')).toEqual([]);
			});
			await admin.begin(async (request) => {
				await request.unsafe('SET LOCAL ROLE strata_app');
				await request.unsafe("SELECT set_config('app.bypass_rls', 'true', true)");

				expect(await request.unsafe('SELECT id FROM notes')).toEqual([]);
				expect(await request.unsafe('SELECT id FROM strata_outbox_event')).toEqual([
					{ id: 'global' },
				]);

				await request.unsafe("SELECT set_config('app.workspace_id', '10', true)");

				expect(await request.unsafe('SELECT id FROM notes')).toEqual([{ id: 1 }]);
				expect(await request.unsafe('SELECT id FROM strata_outbox_event')).toEqual([{ id: 'own' }]);
				expect(await request.unsafe('SELECT event_id FROM strata_outbox_delivery')).toEqual([
					{ event_id: 'own' },
				]);
				expect(
					await request.unsafe('UPDATE notes SET workspace_id = 10 WHERE id = 2 RETURNING id'),
				).toEqual([]);
			});

			await admin.begin(async (request) => {
				await request.unsafe('SET LOCAL ROLE strata_app');
				expect(await request.unsafe('SELECT id FROM notes')).toEqual([]);
			});
			await expect(
				admin.begin(async (request) => {
					await request.unsafe('SET LOCAL ROLE strata_app');
					await request.unsafe(
						"SELECT set_config('app.bypass_rls', 'true', true), set_config('app.workspace_id', '10', true)",
					);
					await request.unsafe('INSERT INTO notes VALUES (3, 20)');
				}),
			).rejects.toThrow('row-level security policy');
		} finally {
			await admin.close();
		}
	}, 'workspace_rls_flag'));
