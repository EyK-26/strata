import {
	assertSameSessionSelection,
	runTenantModelScope,
	suppressModelScope,
} from '#strata-orm-internal';

import type { ExecutionContext } from '../contracts/application';
import type { OwnedExecution } from '../contracts/executionOwnership';
import type { EstablishedDatabasePolicy, ScopedPolicy } from '../contracts/persistence';
import type { DatabaseSession, TransactionSession } from '../database/session';
import { transactionOpenedWith } from '../database/transactionOpening';

export type { EstablishedDatabasePolicy, ScopedPolicy } from '../contracts/persistence';
export function assertBypassIdentifier(identifier: string | number): void {
	if (
		typeof identifier === 'number'
			? Number.isSafeInteger(identifier) && identifier > 0
			: typeof identifier === 'string' && identifier.trim().length > 0
	) {
		return;
	}

	throw new TypeError('RLS bypass requires a caller-supplied identifier that pins the row.');
}

/**
 * System work that names no tenant (a command or scheduled task run by a system actor) may
 * enter any tenant explicitly, one scope at a time. Requests, principals and executions that
 * already name a tenant are bound to that tenant.
 */
function entersAnyTenant(
	context: Pick<ExecutionContext, 'tenant'> & Partial<Pick<ExecutionContext, 'kind' | 'actor'>>,
): boolean {
	return !context.tenant && context.kind !== 'request' && context.actor?.kind === 'system';
}

/** The existing execution tree is the restore barrier, not merely the callback body. */
export function createScopedPolicy(
	ownership: OwnedExecution,
	context: Pick<ExecutionContext, 'tenant'> & Partial<Pick<ExecutionContext, 'kind' | 'actor'>>,
	selectedRoot: DatabaseSession,
): ScopedPolicy {
	return Object.freeze({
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
				!['tenant', 'identifier'].includes(policy.kind)
			) {
				throw new TypeError('Invalid established database policy.');
			}

			if (typeof work !== 'function') {
				throw new TypeError('Policy callback must be a function.');
			}

			if (policy.kind === 'tenant') {
				if (typeof policy.tenantId !== 'number') {
					throw new TypeError('Tenant identity must be a positive integer.');
				}

				assertBypassIdentifier(policy.tenantId);

				if (context.tenant ? context.tenant.id !== policy.tenantId : !entersAnyTenant(context)) {
					throw new Error('Established tenant identity mismatch.');
				}
			}

			if (policy.kind === 'identifier') {
				assertBypassIdentifier(policy.identifier);
			}

			const applied: EstablishedDatabasePolicy = Object.freeze(
				policy.kind === 'tenant'
					? { kind: 'tenant', tenantId: policy.tenantId }
					: { kind: 'identifier', identifier: String(policy.identifier).trim() },
			);

			const setting =
				applied.kind === 'tenant'
					? {
							text: `SELECT set_config('app.tenant_id', $1, true), set_config('app.bypass_identifier', '', true)`,
							params: [String(applied.tenantId)],
						}
					: {
							text: `SELECT set_config('app.bypass_identifier', $1, true), set_config('app.tenant_id', '', true)`,
							params: [String(applied.identifier).trim()],
						};

			const scoped = async (child: TransactionSession) => {
				const observation = await ownership.joined(() =>
					applied.kind === 'tenant'
						? runTenantModelScope(child, () => work(child))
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
					const { value, joined } = await scoped(child);

					if (joined) {
						// SET LOCAL expires at transaction end; retain the former restore admission check.
						assertSameSessionSelection(selectedRoot, child, true);
					}

					return value;
				});
			}

			return selected.transaction(async (child) => {
				const [previous] = await child.execute<{
					tenant_id: string | null;
					bypass_identifier: string | null;
				}>({
					text: `SELECT current_setting('app.tenant_id', true) AS tenant_id,
          current_setting('app.bypass_identifier', true) AS bypass_identifier`,
					params: [],
				});

				// A system execution enters tenants one after another: never a different tenant
				// inside another tenant's transaction, whose writes would then commit together.
				if (
					applied.kind === 'tenant' &&
					!context.tenant &&
					previous?.tenant_id &&
					previous.tenant_id !== String(applied.tenantId)
				) {
					throw new Error(
						"Established tenant identity mismatch: a tenant scope cannot be entered inside another tenant's transaction. Await each tenant scope separately.",
					);
				}

				await child.execute(setting);
				const { value, joined } = await scoped(child);

				if (joined) {
					await child.execute({
						text: `SELECT set_config('app.tenant_id', $1, true),
          set_config('app.bypass_identifier', $2, true)`,
						params: [previous?.tenant_id ?? '', previous?.bypass_identifier ?? ''],
					});
				}

				return value;
			});
		},
	});
}
