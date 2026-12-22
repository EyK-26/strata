import { resourceService, type ServiceDeclaration } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { assertCompatibleMigrationHistory } from '@getstrata/core/database/migrations';
import type { Migration } from '@getstrata/core/database/migrations/types';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { DATABASE_MANAGER_TOKEN } from '@getstrata/core/database/tokens';
import {
	assertSupportedPostgresVersion,
	type LivePostgresRole,
	POSTGRES_RUNTIME_ROLE_SQL,
	POSTGRES_SERVER_VERSION_SQL,
	type PostgresRuntimeGrants,
	type PostgresServerVersionRow,
	postgresTenantSchemaProblemsSql,
} from '@getstrata/core/tenant/enableTenantRls';

import { sharedPostgresRelations } from './databaseProvisioning';
import { assertRlsLiveDatabaseRole } from './secretsGuard';

type Environment = Readonly<Record<string, string | undefined>>;

/** Use a fixed migration inventory and one parameterized lookup on the runtime connection. */
export function migrationInventoryCheck(
	migrations: readonly Pick<Migration, 'name' | 'checksum'>[],
) {
	const expected = Object.freeze(migrations.map(({ name, checksum }) => ({ name, checksum })));

	const names = expected.map(({ name }) => name);

	return async (database: Pick<DatabaseSession, 'execute'>): Promise<boolean> => {
		if (expected.length === 0) {
			return true;
		}

		const records = await database.execute<{ name: string; checksum: string | null }>({
			text: 'SELECT name, checksum FROM public.framework_migrations WHERE name = ANY($1::text[])',
			params: [names],
		});

		const applied = new Map(records.map(({ name, checksum }) => [name, checksum]));

		return expected.every(
			({ name, checksum }) =>
				applied.has(name) && (checksum === undefined || applied.get(name) === checksum),
		);
	};
}

/** The live check and the grant transaction use the same schema rules. */
export function createTenantSchemaCheck(env: Environment, runtimeGrants?: PostgresRuntimeGrants) {
	if (env.TENANCY_DRIVER !== 'rls') {
		return undefined;
	}

	const query = {
		text: postgresTenantSchemaProblemsSql({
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
	connection: string,
	env: Environment,
	inspectTenantSchema?: ReturnType<typeof createTenantSchemaCheck>,
	checkHistory = false,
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
						const pool = manager.connection(connection);

						const [version] = await pool.execute<PostgresServerVersionRow>(
							{ text: POSTGRES_SERVER_VERSION_SQL, params: [] },
							{ signal },
						);

						assertSupportedPostgresVersion(version);
						await assertRlsLiveDatabaseRole({ ...snapshot }, async () => {
							const rows = await pool.execute<LivePostgresRole>(
								{
									text: POSTGRES_RUNTIME_ROLE_SQL,
									params: [],
								},
								{ signal },
							);

							return rows[0] ?? null;
						});

						if (checkHistory) {
							await assertCompatibleMigrationHistory(
								(text) => pool.execute({ text, params: [] }, { signal }),
								'public',
							);
						}

						const problems = await inspectTenantSchema?.(pool);

						if (problems?.length) {
							throw new Error(
								`PostgreSQL tenant schema validation failed: ${problems.map(({ name, reason }) => `${name} (${reason})`).join(', ')}. See the tenancy guide.`,
							);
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
