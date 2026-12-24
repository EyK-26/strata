import { expect } from 'bun:test';

import { auditLogStatements } from '../../src/core/audit/auditSchema';
import { grantPostgresAppRolePrivileges } from '../../src/core/tenant/postgresAppRole';
import { postgresAdminTest } from '../helpers/infrastructure';
import {
	capturePostgresFailure,
	withPostgresProvisioningFixture,
} from '../helpers/postgresProvisioningFixture';

for (const rls of [false, true]) {
	postgresAdminTest(
		`the runtime role appends audit rows and only marks them exported (rls: ${rls})`,
		async () => {
			await withPostgresProvisioningFixture(async (f) => {
				const administrator = new URL(process.env.MIGRATION_DATABASE_URL ?? '').username;

				const admin = f.connection(administrator);

				for (const statement of auditLogStatements(rls)) {
					await f.owner.unsafe(statement);
				}

				await grantPostgresAppRolePrivileges(admin, {
					database: f.databases[0],
					role: f.runtimeRole,
					rls,
				});

				const append = (runtime: typeof f.runtime) =>
					rls
						? runtime.begin(async (tx) => {
								await tx.unsafe("SELECT set_config('app.tenant_id', '1', true)");
								await tx.unsafe(
									"INSERT INTO audit_log (tenant_id, action, subject_type) VALUES (1, 'created', 'task')",
								);
							})
						: runtime.unsafe(
								"INSERT INTO audit_log (action, subject_type) VALUES ('created', 'task')",
							);

				await append(f.runtime);
				expect(
					await capturePostgresFailure(() =>
						f.runtime.unsafe("UPDATE audit_log SET action = 'rewritten'"),
					),
				).toBe('42501');
				expect(await capturePostgresFailure(() => f.runtime.unsafe('DELETE FROM audit_log'))).toBe(
					'42501',
				);
				// The exporter of an app without RLS acknowledges on the runtime connection.
				expect(
					await capturePostgresFailure(() =>
						f.runtime.unsafe('UPDATE audit_log SET exported_at = NOW() WHERE exported_at IS NULL'),
					),
				).toBe(rls ? '42501' : null);
				expect(await admin.unsafe("SELECT action FROM audit_log WHERE action = 'created'")).toEqual(
					[{ action: 'created' }],
				);
			});
		},
		60_000,
	);
}

postgresAdminTest(
	'provisioning refuses an audit log without exported_at before granting anything',
	async () => {
		await withPostgresProvisioningFixture(async (f) => {
			const administrator = new URL(process.env.MIGRATION_DATABASE_URL ?? '').username;

			const admin = f.connection(administrator);

			await f.owner.unsafe('CREATE TABLE audit_log (id BIGSERIAL PRIMARY KEY, action TEXT)');

			await expect(
				grantPostgresAppRolePrivileges(admin, {
					database: f.databases[0],
					role: f.runtimeRole,
				}),
			).rejects.toThrow(
				'Table public.audit_log is missing the column exported_at, which the starter schema',
			);
			expect(
				await admin.unsafe(
					`SELECT has_table_privilege('${f.runtimeRole}', 'audit_log', 'SELECT') AS allowed`,
				),
			).toEqual([{ allowed: false }]);
		});
	},
	60_000,
);
