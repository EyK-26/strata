import { expect } from 'bun:test';

import type { SQL } from 'bun';

import { Schema } from '#core/database/schema/schema';
import {
	enableWorkspaceRlsSql,
	postgresWorkspaceSchemaProblemsSql,
	RLS_HELPER_SQL,
} from '#core/workspace/enableWorkspaceRls';

import { postgresAdminTest } from '../helpers/infrastructure';
import {
	postgresFailureCode,
	withPostgresProvisioningFixture,
} from '../helpers/postgresProvisioningFixture';

/** PostgreSQL checks and cascades foreign keys without row-level security. */
postgresAdminTest(
	'a workspace-scoped foreign key keeps references, probes and cascades inside the workspace',
	async () => {
		await withPostgresProvisioningFixture(async ({ admin, runtime, runtimeRole }) => {
			await admin.unsafe(RLS_HELPER_SQL);
			await Schema.run(admin, (schema) => {
				schema.create('fk_tasks', (table) => {
					table.id();
					table.integer('workspace_id');
					table.unique(['workspace_id', 'id']);
				});
				schema.create('fk_comments', (table) => {
					table.id();
					table.integer('workspace_id');
					table.foreignId('task_id').constrainedToWorkspace('fk_tasks').cascadeOnDelete();
					table
						.foreignId('pinned_task_id')
						.nullable()
						.constrainedToWorkspace('fk_tasks')
						.nullOnDelete();
				});
			});
			await admin.unsafe(
				`${enableWorkspaceRlsSql('fk_tasks')}\n${enableWorkspaceRlsSql('fk_comments')}
				GRANT SELECT, INSERT, UPDATE, DELETE ON fk_tasks, fk_comments TO ${runtimeRole};
				GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ${runtimeRole};
				INSERT INTO fk_tasks (id, workspace_id) VALUES (1, 2), (2, 3), (3, 3);
				INSERT INTO fk_comments (workspace_id, task_id, pinned_task_id) VALUES (3, 2, 3);`,
			);

			const asWorkspace = <T>(workspace: number, work: (tx: SQL) => Promise<T>) =>
				runtime.begin(async (tx) => {
					await tx.unsafe("SELECT set_config('app.workspace_id', $1, true)", [String(workspace)]);

					return work(tx);
				});

			const failure = async (work: () => Promise<unknown>) =>
				work().then(
					() => 'inserted',
					(error: unknown) => postgresFailureCode(error),
				);

			// Workspace 2 cannot link to workspace 3's task, and the refusal is the one a missing id
			// gets: the key is no existence oracle.
			for (const task of [2, 999]) {
				expect(
					await failure(() =>
						asWorkspace(2, (tx) =>
							tx.unsafe('INSERT INTO fk_comments (workspace_id, task_id) VALUES (2, $1)', [task]),
						),
					),
				).toBe('23503');
			}

			expect(
				await asWorkspace(2, (tx) =>
					tx.unsafe(
						'INSERT INTO fk_comments (workspace_id, task_id) VALUES (2, 1) RETURNING task_id',
					),
				),
			).toEqual([{ task_id: 1 }]);

			// Deleting workspace 3's tasks cascades and clears only workspace 3's references.
			await asWorkspace(3, (tx) => tx.unsafe('DELETE FROM fk_tasks WHERE id = 3'));
			expect(
				await admin.unsafe(
					'SELECT workspace_id, task_id, pinned_task_id FROM fk_comments ORDER BY workspace_id',
				),
			).toEqual([
				{ workspace_id: 2, task_id: 1, pinned_task_id: null },
				{ workspace_id: 3, task_id: 2, pinned_task_id: null },
			]);
			await asWorkspace(3, (tx) => tx.unsafe('DELETE FROM fk_tasks WHERE id = 2'));
			expect(await admin.unsafe('SELECT workspace_id, task_id FROM fk_comments')).toEqual([
				{ workspace_id: 2, task_id: 1 },
			]);
		});
	},
);

postgresAdminTest(
	'a workspace table may key to users as it is, and to another workspace table only in pairs',
	async () => {
		await withPostgresProvisioningFixture(async ({ admin }) => {
			await admin.unsafe(RLS_HELPER_SQL);
			await admin.unsafe('CREATE TABLE workspaces (id SERIAL PRIMARY KEY)');
			await Schema.run(admin, (schema) => {
				schema.createWorkspaceTable('users', (table) => {
					table.id();
				});
				schema.createWorkspaceTable('fk_projects', (table) => {
					table.id();
					table.foreignId('owner_id').constrained('users');
				});
				schema.createWorkspaceTable('fk_notes', (table) => {
					table.id();
					table.foreignId('project_id').constrained('fk_projects');
				});
			});

			const problems = await admin.unsafe<{ name: string }[]>(
				postgresWorkspaceSchemaProblemsSql({ unisolatedTables: { exempt: ['workspaces'] } }),
			);

			expect(problems.map(({ name }) => name)).toEqual(['fk_notes.fk_notes_project_id_fkey']);
		});
	},
);
