import { expect } from 'bun:test';

import type { SQL } from 'bun';

import { Schema } from '#core/database/schema/index';
import {
	enableTenantRlsSql,
	postgresTenantSchemaProblemsSql,
	RLS_HELPER_SQL,
} from '#core/tenant/enableTenantRls';

import { postgresAdminTest } from '../helpers/infrastructure';
import {
	postgresFailureCode,
	withPostgresProvisioningFixture,
} from '../helpers/postgresProvisioningFixture';

/** PostgreSQL checks and cascades foreign keys without row-level security. */
postgresAdminTest(
	'a tenant-scoped foreign key keeps references, probes and cascades inside the tenant',
	async () => {
		await withPostgresProvisioningFixture(async ({ admin, runtime, runtimeRole }) => {
			await admin.unsafe(RLS_HELPER_SQL);
			await Schema.run(admin, (schema) => {
				schema.create('fk_tasks', (table) => {
					table.id();
					table.integer('tenant_id');
					table.unique(['tenant_id', 'id']);
				});
				schema.create('fk_comments', (table) => {
					table.id();
					table.integer('tenant_id');
					table.foreignId('task_id', 'integer').constrainedToTenant('fk_tasks').cascadeOnDelete();
					table
						.foreignId('pinned_task_id', 'integer')
						.nullable()
						.constrainedToTenant('fk_tasks')
						.nullOnDelete();
				});
			});
			await admin.unsafe(
				`${enableTenantRlsSql('fk_tasks')}\n${enableTenantRlsSql('fk_comments')}
				GRANT SELECT, INSERT, UPDATE, DELETE ON fk_tasks, fk_comments TO ${runtimeRole};
				GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ${runtimeRole};
				INSERT INTO fk_tasks (id, tenant_id) VALUES (1, 2), (2, 3), (3, 3);
				INSERT INTO fk_comments (tenant_id, task_id, pinned_task_id) VALUES (3, 2, 3);`,
			);

			const asTenant = <T>(tenant: number, work: (tx: SQL) => Promise<T>) =>
				runtime.begin(async (tx) => {
					await tx.unsafe("SELECT set_config('app.tenant_id', $1, true)", [String(tenant)]);

					return work(tx);
				});

			const failure = async (work: () => Promise<unknown>) =>
				work().then(
					() => 'inserted',
					(error: unknown) => postgresFailureCode(error),
				);

			// Tenant 2 cannot link to tenant 3's task, and the refusal is the one a missing id
			// gets: the key is no existence oracle.
			for (const task of [2, 999]) {
				expect(
					await failure(() =>
						asTenant(2, (tx) =>
							tx.unsafe('INSERT INTO fk_comments (tenant_id, task_id) VALUES (2, $1)', [task]),
						),
					),
				).toBe('23503');
			}

			expect(
				await asTenant(2, (tx) =>
					tx.unsafe('INSERT INTO fk_comments (tenant_id, task_id) VALUES (2, 1) RETURNING task_id'),
				),
			).toEqual([{ task_id: 1 }]);

			// Deleting tenant 3's tasks cascades and clears only tenant 3's references.
			await asTenant(3, (tx) => tx.unsafe('DELETE FROM fk_tasks WHERE id = 3'));
			expect(
				await admin.unsafe(
					'SELECT tenant_id, task_id, pinned_task_id FROM fk_comments ORDER BY tenant_id',
				),
			).toEqual([
				{ tenant_id: 2, task_id: 1, pinned_task_id: null },
				{ tenant_id: 3, task_id: 2, pinned_task_id: null },
			]);
			await asTenant(3, (tx) => tx.unsafe('DELETE FROM fk_tasks WHERE id = 2'));
			expect(await admin.unsafe('SELECT tenant_id, task_id FROM fk_comments')).toEqual([
				{ tenant_id: 2, task_id: 1 },
			]);
		});
	},
	30_000,
);

postgresAdminTest(
	'a workspace table may key to users as it is, and to another workspace table only in pairs',
	async () => {
		await withPostgresProvisioningFixture(async ({ admin }) => {
			await admin.unsafe(RLS_HELPER_SQL);
			await admin.unsafe('CREATE TABLE tenant (id SERIAL PRIMARY KEY)');
			await Schema.run(admin, (schema) => {
				schema.createTenantTable('users', (table) => {
					table.id();
				});
				schema.createTenantTable('fk_projects', (table) => {
					table.id();
					table.foreignId('owner_id', 'integer').constrained('users');
				});
				schema.createTenantTable('fk_notes', (table) => {
					table.id();
					table.foreignId('project_id', 'integer').constrained('fk_projects');
				});
			});

			const problems = await admin.unsafe<{ name: string }[]>(
				postgresTenantSchemaProblemsSql({ unisolatedTables: { exempt: ['tenant'] } }),
			);

			expect(problems.map(({ name }) => name)).toEqual(['fk_notes.fk_notes_project_id_fkey']);
		});
	},
	30_000,
);
