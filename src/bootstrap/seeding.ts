/** One development seed: an execution, a transaction, models ready and accounts to create. */

import type { PersistenceInvocation, ScopedPolicy } from '#core/contracts/persistence';
import { classifyPostgresFailure, isPostgresError } from '#core/database/errors';
import { DB } from '#core/database/model';
import type { TransactionSession } from '#core/database/session';
import { isProductionEnv } from '#core/runtime/appEnv';
import { type LivePostgresRole, POSTGRES_RUNTIME_ROLE_SQL } from '#core/tenant/enableTenantRls';
import type { TenantContext } from '#core/tenant/tenantContext';
import { runWithTenantDatabase } from '#core/tenant/tenantDatabaseScope';

import { createSeedAccounts, type IdentityLinking, NO_ACCOUNTS } from './auth/accountCreation';
import type { AccountDirectoryDefinition } from './auth/accountDirectory';
import type { ModuleServices, SeedContext } from './contracts';
import { assertRlsLiveDatabaseRole } from './secretsGuard';

interface SeedRunnerOptions {
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly invoke: PersistenceInvocation;
	readonly rls: boolean;
	readonly accounts?: AccountDirectoryDefinition;
	readonly linking: IdentityLinking;
	readonly services: ModuleServices;
	/**
	 * The lookup requests resolve a workspace with, outside any tenant scope: the runtime role
	 * cannot read the workspaces. Present in an RLS application.
	 */
	readonly resolveTenant: ((id: number) => Promise<TenantContext | null>) | undefined;
}

/**
 * A seed that reaches past its workspace is refused by PostgreSQL, whose message reads like a
 * missing grant. Say what the seed may do instead; granting the role more would undo isolation.
 */
function workspaceRefusal(error: unknown, tenantId: number): Error | undefined {
	let current = error;

	for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
		if (isPostgresError(current) && classifyPostgresFailure(current)?.sqlState === '42501') {
			return new Error(
				`The seed runs inside workspace ${tenantId} as the runtime role, so it cannot create workspaces or write another workspace's rows. Create one with \`bun strata workspace:create <slug>\` and seed it with \`bun strata db:seed --tenant <id>\`. PostgreSQL: ${current.message}`,
			);
		}

		current = current.cause;
	}

	return undefined;
}

/** The workspace a seed or a command writes in, which code it calls reads as the current one. */
async function requireWorkspace(
	resolve: (id: number) => Promise<TenantContext | null>,
	id: number,
): Promise<TenantContext> {
	const tenant = await resolve(id);

	if (!tenant) {
		throw new Error(
			`Workspace ${id} does not exist or is suspended. Create one with \`bun strata workspace:create <slug>\`.`,
		);
	}

	return tenant;
}

function createSeedRunner(options: SeedRunnerOptions) {
	const { environment, invoke, rls, accounts, linking, services, resolveTenant } = options;

	return async (
		run: (context: SeedContext) => unknown,
		{ workspaceId }: { readonly workspaceId?: number } = {},
	): Promise<void> => {
		if (isProductionEnv(environment)) {
			throw new Error('Demo seeding is disabled in production and staging.');
		}

		if (!rls && workspaceId !== undefined) {
			throw new Error('--tenant is available only in an RLS application.');
		}

		const tenantId = workspaceId ?? 1;

		if (rls) {
			// The account rows below are only as isolated as the role that serves requests.
			await invoke(
				{ kind: 'command', actor: { kind: 'system', policy: 'db.seed.role' } },
				async ({ database }) => {
					await assertRlsLiveDatabaseRole(environment, async () => {
						const [role] = await database.execute<LivePostgresRole>({
							text: POSTGRES_RUNTIME_ROLE_SQL,
							params: [],
						});

						return role ?? null;
					});
				},
			);
		}

		const tenant = resolveTenant ? await requireWorkspace(resolveTenant, tenantId) : undefined;

		const reports: string[] = [];

		const seed = async (database: TransactionSession, policy: ScopedPolicy) => {
			await DB.run(database, async () => {
				await run(
					Object.freeze({
						environment,
						database,
						services,
						accounts: accounts
							? createSeedAccounts(
									database,
									{ accounts, environment, linking, policy },
									tenantId,
									(line) => reports.push(line),
								)
							: NO_ACCOUNTS,
					}),
				);
			});
		};

		// Under RLS the seed runs as the role that serves requests, inside its workspace.
		await invoke(
			{
				kind: 'command',
				actor: { kind: 'system', policy: 'db.seed' },
				...(rls ? { tenant: { id: tenantId } } : {}),
			},
			async ({ database, policy }) => {
				if (!tenant) {
					return database.transaction((db) => seed(db, policy));
				}

				try {
					return await runWithTenantDatabase(database, policy, tenant, (db) => seed(db, policy));
				} catch (error) {
					throw workspaceRefusal(error, tenantId) ?? error;
				}
			},
		);

		// The transaction has committed: what these lines say is now true.
		for (const line of reports) {
			console.log(line);
		}
	};
}

export { createSeedRunner, requireWorkspace };
