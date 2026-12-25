/** What a command of the application, and the tinker prompt, reach the database through. */

import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import type { DatabaseSession, TransactionSession } from '@getstrata/core/database/session';
import type { TenantContext } from '@getstrata/core/tenant/tenantContext';
import { runWithTenantDatabase } from '@getstrata/core/tenant/tenantDatabaseScope';

import { createSeedAccounts, NO_ACCOUNTS, type SeedAccounts } from './auth/accountCreation';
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
}

interface CommandScopeOptions {
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly invoke: PersistenceInvocation;
	readonly accounts?: AccountDirectoryDefinition;
	/** As for seeds: present in an RLS application. */
	readonly resolveTenant: ((id: number) => Promise<TenantContext | null>) | undefined;
}

function createCommandScope(options: CommandScopeOptions): CommandScope {
	const { environment, invoke, accounts, resolveTenant } = options;

	/** Accounts written through `session`, one transaction each. */
	function accountsOf(
		session: DatabaseSession | TransactionSession,
		tenantId: number | undefined,
		report: (line: string) => void,
	): SeedAccounts {
		if (!accounts) {
			return NO_ACCOUNTS;
		}

		return Object.freeze<SeedAccounts>({
			async create(account) {
				if (tenantId === undefined && resolveTenant) {
					throw new Error('Create accounts inside a workspace, with withWorkspace(id, ...).');
				}

				const reports: string[] = [];

				const created = await session.transaction((db) =>
					createSeedAccounts(db, { accounts, environment }, tenantId ?? 1, (line) =>
						reports.push(line),
					).create(account),
				);

				for (const line of reports) {
					report(line);
				}

				return created;
			},
		});
	}

	return Object.freeze<CommandScope>({
		withDatabase: (work, signal) =>
			invoke({ kind: 'command', signal }, ({ database }) =>
				// Each account is committed when it is created, whatever the command does next.
				work(database, accountsOf(database, undefined, console.log)),
			),
		async withWorkspace(workspaceId, work, signal) {
			const id = Number(workspaceId);

			if (!workspaceId || !/^[1-9]\d*$/.test(workspaceId) || !Number.isSafeInteger(id)) {
				throw new Error('workspace-id must be a positive integer.');
			}

			const tenant = resolveTenant ? await requireWorkspace(resolveTenant, id) : undefined;

			const reports: string[] = [];

			const run = (db: TransactionSession) =>
				work(
					db,
					accountsOf(db, id, (line) => reports.push(line)),
				);

			const result = await invoke(
				{ kind: 'command', tenant: { id }, signal },
				({ database, policy }) =>
					tenant
						? runWithTenantDatabase(database, policy, tenant, run)
						: policy.run(database, { kind: 'tenant', tenantId: id }, run),
			);

			// Only now is the transaction the accounts belong to committed.
			for (const line of reports) {
				console.log(line);
			}

			return result;
		},
	});
}

export type { CommandScope };
export { createCommandScope };
