import type { ExecutionContext } from '../contracts/application';
import type { OwnedExecution } from '../contracts/executionOwnership';
import type { EstablishedDatabasePolicy, ScopedPolicy } from '../contracts/persistence';
import {
	assertSameSessionSelection,
	runWorkspaceModelScope,
	suppressModelScope,
} from '../database/ormInternal';
import type { DatabaseSession, TransactionSession } from '../database/session';
import { transactionOpenedWith } from '../database/transactionOpening';

export type { EstablishedDatabasePolicy, ScopedPolicy } from '../contracts/persistence';
function assertAccountIdentifier(identifier: string | number): void {
	if (
		typeof identifier === 'number'
			? Number.isSafeInteger(identifier) && identifier > 0
			: typeof identifier === 'string' && identifier.trim().length > 0
	) {
		return;
	}

	throw new TypeError('RLS bypass requires a caller-supplied identifier that pins the row.');
}

function identifierSetting(identifier: string | number) {
	return {
		text: `SELECT set_config('app.account_identifier', $1, true), set_config('app.workspace_id', '', true)`,
		params: [String(identifier).trim()],
	};
}

// What each policy of `createScopedPolicy` was built over. Two maps of values the policy already
// holds: registering one allocates nothing.
const ownerships = new WeakMap<ScopedPolicy, OwnedExecution>();

const roots = new WeakMap<ScopedPolicy, DatabaseSession>();

/**
 * Identifier scopes that follow one another in one transaction on one connection, for lookups
 * that each pin one row. While `together` runs, a scope that `policy` opens on `database`
 * replaces the identifier immediately before its first statement, in the same flight, and
 * nothing else runs in that transaction. Every other scope, and every scope outside
 * `together`, is the given policy's.
 *
 * Only a policy of `createScopedPolicy` over `database` can be shared. There is nothing to
 * return for any other: its `run`, which may refuse or record scopes, has to see each one.
 */
export function createIdentifierLookups(database: DatabaseSession, policy: ScopedPolicy) {
	const ownership = ownerships.get(policy);

	if (!ownership || roots.get(policy) !== database) {
		return undefined;
	}

	let shared: TransactionSession | undefined;

	let reading = false;

	const lookups: ScopedPolicy = Object.freeze({
		run: async <T>(
			selected: DatabaseSession | TransactionSession,
			mode: EstablishedDatabasePolicy,
			work: (child: TransactionSession) => T | Promise<T>,
		): Promise<T> => {
			const child = shared;

			if (!child || selected !== database || mode.kind !== 'identifier') {
				return policy.run(selected, mode, work);
			}

			assertAccountIdentifier(mode.identifier);

			// A second scope would replace the identifier under the first one's statements.
			if (reading) {
				throw new Error('Lookups that share a transaction run one at a time.');
			}

			reading = true;
			try {
				// Sent first, so the statements of `work` follow it on the connection. A failed
				// setting aborts the transaction, so none of them can run without it. `work` is
				// joined, so nothing it leaves behind can run under the next lookup's identifier.
				const [applied, read] = await Promise.allSettled([
					child.execute(identifierSetting(mode.identifier)),
					ownership
						.joined(() => suppressModelScope(() => work(child)))
						.then(({ body }) => {
							if (!body.ok) {
								throw body.error;
							}

							return body.value;
						}),
				]);

				if (applied.status === 'rejected') {
					throw applied.reason;
				}

				if (read.status === 'rejected') {
					throw read.reason;
				}

				return read.value;
			} finally {
				reading = false;
			}
		},
	});

	return Object.freeze({
		policy: lookups,
		together: <T>(work: () => Promise<T>): Promise<T> =>
			database.transaction(async (child) => {
				shared = child;
				try {
					return await work();
				} finally {
					shared = undefined;
				}
			}),
	});
}

/**
 * System work that names no workspace (a command or scheduled task run by a system actor) may
 * enter any workspace explicitly, one scope at a time. Requests, principals and executions that
 * already name a workspace are bound to that workspace.
 */
function entersAnyWorkspace(
	context: Pick<ExecutionContext, 'workspace'> & Partial<Pick<ExecutionContext, 'kind' | 'actor'>>,
): boolean {
	return !context.workspace && context.kind !== 'request' && context.actor?.kind === 'system';
}

/** The existing execution tree is the restore barrier, not merely the callback body. */
export function createScopedPolicy(
	ownership: OwnedExecution,
	context: Pick<ExecutionContext, 'workspace'> & Partial<Pick<ExecutionContext, 'kind' | 'actor'>>,
	selectedRoot: DatabaseSession,
): ScopedPolicy {
	const scoped: ScopedPolicy = Object.freeze({
		// Async so that every validation failure below rejects the returned promise.
		run: async <T>(
			selected: DatabaseSession | TransactionSession,
			policy: EstablishedDatabasePolicy,
			work: (child: TransactionSession) => T | Promise<T>,
		): Promise<T> => {
			const nested = assertSameSessionSelection(selectedRoot, selected);

			if (
				!policy ||
				typeof policy !== 'object' ||
				!['workspace', 'identifier'].includes(policy.kind)
			) {
				throw new TypeError('Invalid established database policy.');
			}

			if (typeof work !== 'function') {
				throw new TypeError('Policy callback must be a function.');
			}

			if (policy.kind === 'workspace') {
				if (typeof policy.workspaceId !== 'number') {
					throw new TypeError('Workspace identity must be a positive integer.');
				}

				assertAccountIdentifier(policy.workspaceId);

				if (
					context.workspace
						? context.workspace.id !== policy.workspaceId
						: !entersAnyWorkspace(context)
				) {
					throw new Error('Established workspace identity mismatch.');
				}
			}

			if (policy.kind === 'identifier') {
				assertAccountIdentifier(policy.identifier);
			}

			const applied: EstablishedDatabasePolicy = Object.freeze(
				policy.kind === 'workspace'
					? { kind: 'workspace', workspaceId: policy.workspaceId }
					: { kind: 'identifier', identifier: String(policy.identifier).trim() },
			);

			const setting =
				applied.kind === 'workspace'
					? {
							text: `SELECT set_config('app.workspace_id', $1, true), set_config('app.account_identifier', '', true)`,
							params: [String(applied.workspaceId)],
						}
					: identifierSetting(applied.identifier);

			const joinedWork = async (child: TransactionSession) => {
				const observation = await ownership.joined(() =>
					applied.kind === 'workspace'
						? runWorkspaceModelScope(child, () => work(child))
						: suppressModelScope(() => work(child)),
				);

				if (!observation.body.ok) {
					throw observation.body.error;
				}

				// Strict descendant failures already belong to the controller's tree. Returning
				// the body value does not authorize commit; never reinsert its error summary.
				return {
					value: observation.body.value,
					joined: !observation.strictFailed && !observation.retained,
				};
			};

			// The setting is the transaction's first statement: it can share the BEGIN round trip.
			if (!nested) {
				return transactionOpenedWith(selected, setting, async (child) => {
					const { value, joined } = await joinedWork(child);

					if (joined) {
						// SET LOCAL expires at transaction end; still refuse a changed session selection.
						assertSameSessionSelection(selectedRoot, child, true);
					}

					return value;
				});
			}

			return selected.transaction(async (child) => {
				const [previous] = await child.execute<{
					workspace_id: string | null;
					account_identifier: string | null;
				}>({
					text: `SELECT current_setting('app.workspace_id', true) AS workspace_id,
          current_setting('app.account_identifier', true) AS account_identifier`,
					params: [],
				});

				// A system execution enters workspaces one after another: never a different workspace
				// inside another workspace's transaction, whose writes would then commit together.
				if (
					applied.kind === 'workspace' &&
					!context.workspace &&
					previous?.workspace_id &&
					previous.workspace_id !== String(applied.workspaceId)
				) {
					throw new Error(
						"Established workspace identity mismatch: a workspace scope cannot be entered inside another workspace's transaction. Await each workspace scope separately.",
					);
				}

				await child.execute(setting);
				const { value, joined } = await joinedWork(child);

				if (joined) {
					await child.execute({
						text: `SELECT set_config('app.workspace_id', $1, true),
          set_config('app.account_identifier', $2, true)`,
						params: [previous?.workspace_id ?? '', previous?.account_identifier ?? ''],
					});
				}

				return value;
			});
		},
	});

	ownerships.set(scoped, ownership);
	roots.set(scoped, selectedRoot);

	return scoped;
}
