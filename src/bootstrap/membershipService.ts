import { resolveUserId, roleAllows } from '@getstrata/core/auth/accessControl';
import type { AuthUser } from '@getstrata/core/auth/authContext';
import type { OrganizationMemberRole } from '@getstrata/core/contracts/membership';
import type { ExecutionPersistence } from '@getstrata/core/contracts/persistence';
import type { TransactionSession } from '@getstrata/core/database/session';
import { ForbiddenError } from '@getstrata/core/errors/http';

import type { MetadataPorts } from './persistenceContracts';

export { resolveMembershipService } from '@getstrata/core/auth/membershipService';

type ActiveMembership = { organization_id: number; role: OrganizationMemberRole };

/** Read the account's live grants once, before business database access begins. */
export function workspaceMetadata(
	ports: ExecutionPersistence,
	workspaceAbilities: NonNullable<MetadataPorts['workspaceAbilities']>,
) {
	return {
		workspaceAbilities,
		// Host selection replaces the single-account resolver in workspace mode.
		userTenantId: async () => {
			throw new Error('Workspace access requires host selection.');
		},
		memberships(user: AuthUser) {
			const userId = resolveUserId(user);

			const tokenId = user.tokenId;

			return ports.policy.run(ports.database, { kind: 'identifier', identifier: userId }, (db) =>
				db.execute<ActiveMembership>({
					text: `SELECT m.tenant_id AS organization_id, m.role
						FROM workspace_memberships m
						WHERE m.user_id = $1 AND m.status = 'active'${
							tokenId === undefined
								? ''
								: ` AND EXISTS (
									SELECT 1 FROM api_tokens t
									WHERE t.id = $2 AND t.user_id = m.user_id AND t.tenant_id = m.tenant_id
										AND t.expires_at > NOW()
								)`
						}`,
					params: tokenId === undefined ? [userId] : [userId, tokenId],
				}),
			);
		},
	};
}

/** Use inside a tenant transaction. The actor comes from the authenticated
 * request or a trusted command/job envelope, never the action payload. */
export async function requireWorkspaceRole(
	db: TransactionSession,
	actor: AuthUser,
	minimum: OrganizationMemberRole = 'member',
) {
	if (actor.isActive !== true) {
		throw new ForbiddenError('Active account required.');
	}

	const [row] = await db.execute<{ role: OrganizationMemberRole }>({
		text: `SELECT role FROM workspace_memberships
			WHERE tenant_id = app_current_tenant_id() AND user_id = $1 AND status = 'active'
			FOR SHARE`,
		params: [resolveUserId(actor)],
	});

	const assured = actor.mfaEnabled === true && Boolean(actor.emailVerifiedAt);

	const role = assured ? row?.role : row && 'member';

	if (!role || !roleAllows(role, minimum)) {
		throw new ForbiddenError('Active workspace role required.');
	}

	return role;
}

type WorkspaceChange =
	| { action: 'invite'; userId: number }
	| { action: 'role'; userId: number; role: 'admin' | 'member' }
	| { action: 'remove' | 'suspend' | 'resume'; userId: number };

/** Only an owner can grant or withdraw administrator rights. Owner transfer
 * is a separate operation. Repeating an invitation never restores access. */
export async function changeWorkspaceMember(
	db: TransactionSession,
	actor: AuthUser,
	change: WorkspaceChange,
) {
	const role = await requireWorkspaceRole(db, actor, 'admin');

	if (actor.tokenId !== undefined && !actor.abilities?.includes('workspace:manage')) {
		throw new ForbiddenError('Workspace management ability required.');
	}

	if (resolveUserId(actor) === change.userId || (change.action === 'role' && role !== 'owner')) {
		throw new ForbiddenError('Workspace change is not permitted.');
	}

	if (change.action === 'invite') {
		const rows = await db.execute({
			text: `INSERT INTO workspace_memberships (tenant_id, user_id, role, status)
				VALUES (app_current_tenant_id(), $1, 'member', 'invited')
				ON CONFLICT DO NOTHING RETURNING user_id`,
			params: [change.userId],
		});

		return rows.length === 1;
	}

	const target = `tenant_id = app_current_tenant_id() AND user_id = $1
		AND (role = 'member' OR (role = 'admin' AND $2 = 'owner'))`;

	let text: string;

	const params = [change.userId, role];

	switch (change.action) {
		case 'role':
			text = `UPDATE workspace_memberships SET role = $3 WHERE ${target}
				AND status = 'active' AND $3 IN ('admin', 'member')`;
			params.push(change.role);
			break;
		case 'suspend':
			text = `UPDATE workspace_memberships SET status = 'suspended'
				WHERE ${target} AND status = 'active'`;
			break;
		case 'resume':
			text = `UPDATE workspace_memberships SET status = 'active'
				WHERE ${target} AND status = 'suspended'`;
			break;
		case 'remove':
			text = `DELETE FROM workspace_memberships WHERE ${target}`;
			break;
		default:
			throw new TypeError('Unknown workspace change.');
	}

	const rows = await db.execute({ text: `${text} RETURNING user_id`, params });

	return rows.length === 1;
}

/** The accepting principal must already be signed in to the shared account. */
export async function acceptWorkspaceInvite(db: TransactionSession, user: AuthUser) {
	if (!user.emailVerifiedAt || user.isActive !== true) {
		throw new ForbiddenError('Verify your account before joining a workspace.');
	}

	const rows = await db.execute({
		text: `UPDATE workspace_memberships SET status = 'active'
			WHERE tenant_id = app_current_tenant_id() AND user_id = $1 AND status = 'invited'
			RETURNING user_id`,
		params: [resolveUserId(user)],
	});

	return rows.length === 1;
}
