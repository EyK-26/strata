import { resourceService, type ServiceDeclaration } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import type { Migration } from '#core/database/migrations/types';
import type { DatabaseSession } from '#core/database/session';
import { DATABASE_MANAGER_TOKEN } from '#core/database/tokens';
import {
	assertSupportedPostgresVersion,
	type LivePostgresRole,
	POSTGRES_RUNTIME_ROLE_SQL,
	POSTGRES_SERVER_VERSION_SQL,
	type PostgresRuntimeGrants,
	type PostgresServerVersionRow,
	postgresWorkspaceSchemaProblemsSql,
} from '#core/workspace/enableWorkspaceRls';

import { sharedPostgresRelations, workspaceSchemaFailure } from './databaseProvisioning';
import { assertRlsLiveDatabaseRole } from './secretsGuard';

type Environment = Readonly<Record<string, string | undefined>>;

/** Use a fixed migration inventory and one parameterized lookup on the runtime connection. */
export function migrationInventoryCheck(migrations: readonly Pick<Migration, 'name'>[]) {
	const names = Object.freeze(migrations.map(({ name }) => name));

	return async (database: Pick<DatabaseSession, 'execute'>): Promise<boolean> => {
		if (names.length === 0) {
			return true;
		}

		const records = await database.execute<{ name: string }>({
			text: 'SELECT name FROM public.framework_migrations WHERE name = ANY($1::text[])',
			params: [names],
		});

		const applied = new Set(records.map(({ name }) => name));

		return names.every((name) => applied.has(name));
	};
}

/** With workspaces: the live check and the grant transaction use the same schema rules. */
export function createWorkspaceSchemaCheck(
	env: Environment,
	runtimeGrants?: PostgresRuntimeGrants,
) {
	const query = {
		text: postgresWorkspaceSchemaProblemsSql({
			runtimeGrants,
			unisolatedTables: { exempt: sharedPostgresRelations(env) },
		}),
		params: [],
	};

	return async (database: Pick<DatabaseSession, 'execute'>) =>
		database.execute<{ name: string; reason: string }>(query);
}

/** Declared app graph dependency keeps awaited native probes before transport admission. */
export function createDatabaseReadinessBindings(
	env: Environment,
	/** Given for an application with workspaces, whose login is checked too. */
	inspectWorkspaceSchema?: ReturnType<typeof createWorkspaceSchemaCheck>,
): readonly ServiceDeclaration[] {
	const snapshot = Object.freeze({ ...env });

	const ready = createServiceToken<boolean>('database.readiness');

	return Object.freeze([
		resourceService(ready, {
			lifetime: 'application',
			dependencies: [DATABASE_MANAGER_TOKEN] as const,
			create: (manager) => ({
				name: 'database.readiness',
				async open(signal) {
					try {
						const { pool } = manager;

						const [version] = await pool.execute<PostgresServerVersionRow>(
							{ text: POSTGRES_SERVER_VERSION_SQL, params: [] },
							{ signal, cancel: signal },
						);

						assertSupportedPostgresVersion(version);

						if (inspectWorkspaceSchema) {
							await assertRlsLiveDatabaseRole({ ...snapshot }, async () => {
								const rows = await pool.execute<LivePostgresRole>(
									{
										text: POSTGRES_RUNTIME_ROLE_SQL,
										params: [],
									},
									{ signal, cancel: signal },
								);

								return rows[0] ?? null;
							});

							const problems = await inspectWorkspaceSchema(pool);

							if (problems.length) {
								throw workspaceSchemaFailure(problems);
							}
						}

						return { ok: true as const, value: true };
					} catch (error) {
						// This probe acquired no independent native resource; the borrowed pool
						// remains registered in its original canonical resource declaration.
						return { ok: false as const, error, disposition: 'not-acquired' as const };
					}
				},
				close: () => undefined,
			}),
		}),
	]);
}
