import { revokeUserSessions } from '@getstrata/core/auth/oneTimeToken';
import type { ScopedPolicy, SelectedSession } from '@getstrata/core/contracts/persistence';

const revokers = new WeakMap<
	ScopedPolicy,
	(db: SelectedSession, userId: number) => Promise<void>
>();

/** The HTTP boundary attaches the SCIM-only credential operation to its restricted policy. */
export function bindScimCredentialRevocation(
	policy: ScopedPolicy,
	owner: ScopedPolicy,
	tenantId: number,
) {
	revokers.set(policy, async (db, userId) => {
		const [managed] = await db.execute({
			text: `SELECT 1 FROM auth_scim_profiles WHERE tenant_id = $1 AND user_id = $2
				AND deleted_at IS NULL AND tenant_id = app_current_tenant_id() FOR UPDATE`,
			params: [tenantId, userId],
		});

		if (!managed) {
			throw new Error(
				'SCIM credential revocation requires a managed account in the established workspace.',
			);
		}

		// The account's credentials can include API tokens issued in other workspaces.
		await owner.run(db, { kind: 'identifier', identifier: userId }, (account) =>
			revokeUserSessions(account, userId),
		);
	});
}

export async function revokeScimCredentials(
	policy: ScopedPolicy,
	database: SelectedSession,
	userId: number,
) {
	const revoke = revokers.get(policy);

	if (!revoke) {
		throw new Error('SCIM credential revocation requires an authorized SCIM request.');
	}

	await revoke(database, userId);
}
