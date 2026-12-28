/** What a command of the application, and the tinker prompt, reach the database through. */

import type { PersistenceInvocation, ScopedPolicy } from '#core/contracts/persistence';
import { DB } from '#core/database/model';
import type { DatabaseSession, TransactionSession } from '#core/database/session';
import { DEFAULT_WORKSPACE, type WorkspaceResolver } from '#core/workspace/requestWorkspace';
import { runWithWorkspaceDatabase } from '#core/workspace/workspaceDatabaseScope';

import { forEachActiveWorkspace } from './activeWorkspaces';
import {
	createSeedAccounts,
	type IdentityLinking,
	NO_ACCOUNTS,
	type SeedAccounts,
} from './auth/accountCreation';
import type { AccountDirectoryDefinition } from './auth/accountDirectory';
import { requireWorkspace } from './seeding';

/** `signal` cancels the invocation being started. */
interface CommandScope {
	withDatabase<T>(
		work: (database: DatabaseSession, accounts: SeedAccounts) => T | Promise<T>,
		signal?: AbortSignal,
	): Promise<T>;
	withWorkspace<T>(
		workspaceId: string | undefined,
		work: (database: TransactionSession, accounts: SeedAccounts) => T | Promise<T>,
		signal?: AbortSignal,
	): Promise<T>;
	forEachWorkspace(
		work: (database: TransactionSession, accounts: SeedAccounts, workspaceId: number) => unknown,
		signal?: AbortSignal,
	): Promise<void>;
}

interface CommandScopeOptions {
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly invoke: PersistenceInvocation;
	readonly accounts?: AccountDirectoryDefinition;
	readonly linking: IdentityLinking;
	/** As for seeds: present in an application with workspaces. */
	readonly resolveWorkspace: WorkspaceResolver | undefined;
	/** What lists the workspaces: present in an application with workspaces. */
	readonly operations?: PersistenceInvocation;
}

function createCommandScope(options: CommandScopeOptions): CommandScope {
	const { environment, invoke, accounts, linking, resolveWorkspace, operations } = options;

	/** Accounts written through `session`, one transaction each. */
	function accountsOf(
		session: DatabaseSession | TransactionSession,
		policy: ScopedPolicy,
		workspaceId: number | undefined,
		report: (line: string) => void,
	): SeedAccounts {
		if (!accounts) {
			return NO_ACCOUNTS;
		}

		const directory = accounts;

		/** One account operation: its own transaction, and its lines once that is done. */
		async function write<T>(work: (writer: SeedAccounts) => Promise<T>): Promise<T> {
			if (workspaceId === undefined && resolveWorkspace) {
				throw new Error('Write accounts inside a workspace, with withWorkspace(id, ...).');
			}

			const reports: string[] = [];

			const result = await session.transaction((db) =>
				work(
					createSeedAccounts(
						db,
						{ accounts: directory, environment, linking, policy },
						workspaceId ?? DEFAULT_WORKSPACE.id,
						(line) => reports.push(line),
					),
				),
			);

			for (const line of reports) {
				report(line);
			}

			return result;
		}

		return Object.freeze<SeedAccounts>({
			create: (account) => write((writer) => writer.create(account)),
			linkIdentity: (link) => write((writer) => writer.linkIdentity(link)),
		});
	}

	const withWorkspace: CommandScope['withWorkspace'] = async (workspaceId, work, signal) => {
		const id = Number(workspaceId);

		if (!workspaceId || !/^[1-9]\d*$/.test(workspaceId) || !Number.isSafeInteger(id)) {
			throw new Error('workspace-id must be a positive integer.');
		}

		if (!resolveWorkspace && id !== DEFAULT_WORKSPACE.id) {
			throw new Error(
				`withWorkspace names workspace ${id}, but without workspaces only workspace 1 exists.`,
			);
		}

		const workspace = resolveWorkspace ? await requireWorkspace(resolveWorkspace, id) : undefined;

		const reports: string[] = [];

		const result = await invoke(
			{ kind: 'command', workspace: { id }, signal },
			({ database, policy }) => {
				const run = (db: TransactionSession) =>
					work(
						db,
						accountsOf(db, policy, id, (line) => reports.push(line)),
					);

				return workspace
					? runWithWorkspaceDatabase(database, policy, workspace, run)
					: policy.run(database, { kind: 'workspace', workspaceId: id }, run);
			},
		);

		// Only now is the transaction the accounts belong to committed.
		for (const line of reports) {
			console.log(line);
		}

		return result;
	};

	return Object.freeze<CommandScope>({
		withWorkspace,
		async forEachWorkspace(work, signal) {
			const visit = async (id: number) => {
				await withWorkspace(
					String(id),
					(database, accounts) => work(database, accounts, id),
					signal,
				);
			};

			// Without row-level security the application has one workspace.
			if (!resolveWorkspace) {
				return visit(1);
			}

			if (!operations) {
				throw new Error(
					'forEachWorkspace lists the workspaces over app.operations, which this application has not configured.',
				);
			}

			await forEachActiveWorkspace(
				operations,
				{ kind: 'command', signal, actor: { kind: 'system', policy: 'command.workspaces' } },
				() => signal?.throwIfAborted(),
				async ({ id }) => {
					try {
						await visit(id);
					} catch (error) {
						console.error(`forEachWorkspace stopped at workspace ${id}.`);
						throw error;
					}
				},
			);
		},
		withDatabase: (work, signal) =>
			invoke({ kind: 'command', signal }, ({ database, policy }) =>
				// Models and `DB` use this session; each account is committed when it is created.
				DB.run(database, () =>
					work(database, accountsOf(database, policy, undefined, console.log)),
				),
			),
	});
}

export type { CommandScope };
export { createCommandScope };
