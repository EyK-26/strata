/** One development seed: an execution, a transaction, models ready and accounts to create. */

import type { PersistenceInvocation, ScopedPolicy } from '#core/contracts/persistence';
import { classifyPostgresFailure, isPostgresError } from '#core/database/errors';
import { DB } from '#core/database/model';
import type { TransactionSession } from '#core/database/session';
import { isProductionEnv } from '#core/runtime/appEnv';
import {
	type LivePostgresRole,
	POSTGRES_RUNTIME_ROLE_SQL,
} from '#core/workspace/enableWorkspaceRls';
import type { WorkspaceResolver } from '#core/workspace/requestWorkspace';
import type { WorkspaceContext } from '#core/workspace/workspaceContext';
import { runWithWorkspaceDatabase } from '#core/workspace/workspaceDatabaseScope';

import { createSeedAccounts, type IdentityLinking, NO_ACCOUNTS } from './auth/accountCreation';
import type { AccountDirectoryDefinition } from './auth/accountDirectory';
import type { ModuleServices, SeedContext } from './contracts';
import { assertRlsLiveDatabaseRole } from './secretsGuard';

interface SeedRunnerOptions {
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly invoke: PersistenceInvocation;
	readonly workspaces: boolean;
	readonly accounts?: AccountDirectoryDefinition;
	readonly linking: IdentityLinking;
	readonly services: ModuleServices;
	/**
	 * The lookup requests resolve a workspace with, outside any workspace scope: the runtime role
	 * cannot read the workspaces. Present in an application with workspaces.
	 */
	readonly resolveWorkspace: WorkspaceResolver | undefined;
}

/**
 * A seed that reaches past its workspace is refused by PostgreSQL, whose message reads like a
 * missing grant. Say what the seed may do instead; granting the role more would undo isolation.
 */
function workspaceRefusal(error: unknown, workspaceId: number): Error | undefined {
	let current = error;

	for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
		if (isPostgresError(current) && classifyPostgresFailure(current)?.sqlState === '42501') {
			return new Error(
				`The seed runs inside workspace ${workspaceId} as the runtime role, so it cannot create workspaces or write another workspace's rows. Create one with \`bun strata workspace:create <slug>\` and seed it with \`bun strata db:seed --workspace <id>\`. PostgreSQL: ${current.message}`,
			);
		}

		current = current.cause;
	}

	return undefined;
}

/** The workspace a seed or a command writes in, which code it calls reads as the current one. */
async function requireWorkspace(resolve: WorkspaceResolver, id: number): Promise<WorkspaceContext> {
	const workspace = await resolve(id);

	if (!workspace) {
		throw new Error(
			`Workspace ${id} does not exist or is suspended. Create one with \`bun strata workspace:create <slug>\`.`,
		);
	}

	return workspace;
}

function createSeedRunner(options: SeedRunnerOptions) {
	const { environment, invoke, workspaces, accounts, linking, services, resolveWorkspace } =
		options;

	return async (
		run: (context: SeedContext) => unknown,
		{ workspaceId: chosen }: { readonly workspaceId?: number } = {},
	): Promise<void> => {
		if (isProductionEnv(environment)) {
			throw new Error('Demo seeding is disabled in production and staging.');
		}

		if (!workspaces && chosen !== undefined) {
			throw new Error('--workspace is available only in an application with workspaces.');
		}

		const workspaceId = chosen ?? 1;

		if (workspaces) {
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

		const workspace = resolveWorkspace
			? await requireWorkspace(resolveWorkspace, workspaceId)
			: undefined;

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
									workspaceId,
									(line) => reports.push(line),
								)
							: NO_ACCOUNTS,
					}),
				);
			});
		};

		// With workspaces the seed runs as the role that serves requests, inside its own.
		await invoke(
			{
				kind: 'command',
				actor: { kind: 'system', policy: 'db.seed' },
				...(workspaces ? { workspace: { id: workspaceId } } : {}),
			},
			async ({ database, policy }) => {
				if (!workspace) {
					return database.transaction((db) => seed(db, policy));
				}

				try {
					return await runWithWorkspaceDatabase(database, policy, workspace, (db) =>
						seed(db, policy),
					);
				} catch (error) {
					throw workspaceRefusal(error, workspaceId) ?? error;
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
