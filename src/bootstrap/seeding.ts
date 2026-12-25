/** One development seed: an execution, a transaction, models ready and accounts to create. */

import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import { classifyPostgresFailure, isPostgresError } from '@getstrata/core/database/errors';
import { DB } from '@getstrata/core/database/model';
import type { TransactionSession } from '@getstrata/core/database/session';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';
import {
	type LivePostgresRole,
	POSTGRES_RUNTIME_ROLE_SQL,
} from '@getstrata/core/tenant/enableTenantRls';

import { createSeedAccounts } from './auth/accountCreation';
import type { AccountDirectoryDefinition } from './auth/accountDirectory';
import type { ModuleServices, SeedContext } from './contracts';
import { assertRlsLiveDatabaseRole } from './secretsGuard';

interface SeedRunnerOptions {
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly invoke: PersistenceInvocation;
	readonly rls: boolean;
	readonly accounts?: AccountDirectoryDefinition;
	readonly services: ModuleServices;
	/**
	 * The lookup requests resolve a workspace with, outside any tenant scope: the runtime role
	 * cannot read the workspaces. Present in an RLS application.
	 */
	readonly resolveTenant: ((id: number) => Promise<unknown>) | undefined;
}

const NO_ACCOUNTS: SeedContext['accounts'] = Object.freeze({
	create() {
		throw new Error('This application has no auth, so it has no accounts to seed.');
	},
});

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

function createSeedRunner(options: SeedRunnerOptions) {
	const { environment, invoke, rls, accounts, services, resolveTenant } = options;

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

		if (resolveTenant && !(await resolveTenant(tenantId))) {
			throw new Error(
				`Workspace ${tenantId} does not exist or is suspended. Create one with \`bun strata workspace:create <slug>\`.`,
			);
		}

		const reports: string[] = [];

		const seed = async (database: TransactionSession) => {
			await DB.run(database, async () => {
				await run(
					Object.freeze({
						environment,
						database,
						services,
						accounts: accounts
							? createSeedAccounts(database, { accounts, environment }, tenantId, (line) =>
									reports.push(line),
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
				if (!rls) {
					return database.transaction(seed);
				}

				try {
					return await policy.run(database, { kind: 'tenant', tenantId }, seed);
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

export { createSeedRunner };
