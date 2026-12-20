import { resolveUserId, roleAllows } from '@getstrata/core/auth/accessControl';
import type { AuthUser } from '@getstrata/core/auth/authContext';
import type { OrganizationMemberRole } from '@getstrata/core/contracts/membership';
import type { ExecutionPersistence, SelectedSession } from '@getstrata/core/contracts/persistence';
import type { TransactionSession } from '@getstrata/core/database/session';
import { ForbiddenError, ValidationError } from '@getstrata/core/errors/http';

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

const membershipActions = ['invite', 'remove', 'suspend', 'resume'] as const;

const assignableRoles = ['admin', 'member'] as const;

const userIdSchema = Object.freeze({
	type: 'integer',
	minimum: 1,
	maximum: Number.MAX_SAFE_INTEGER,
});

export const workspaceChangeSchema = {
	oneOf: [
		{
			type: 'object',
			properties: { action: { enum: [...membershipActions] }, userId: userIdSchema },
			required: ['action', 'userId'],
		},
		{
			type: 'object',
			properties: {
				action: { const: 'role' },
				userId: userIdSchema,
				role: { enum: [...assignableRoles] },
			},
			required: ['action', 'userId', 'role'],
		},
	],
};

type WorkspaceChange =
	| { action: 'invite'; userId: number }
	| { action: 'role'; userId: number; role: (typeof assignableRoles)[number] }
	| { action: Exclude<(typeof membershipActions)[number], 'invite'>; userId: number };

/** Validate a workspace administration command at the transport boundary. */
export function parseWorkspaceChange(payload: unknown): WorkspaceChange {
	if (!payload || typeof payload !== 'object' || !('action' in payload) || !('userId' in payload)) {
		throw new ValidationError('A membership action and user id are required.');
	}

	const { action, userId } = payload;

	if (
		typeof userId !== 'number' ||
		!Number.isSafeInteger(userId) ||
		userId < userIdSchema.minimum
	) {
		throw new ValidationError('The user id must be a positive integer.');
	}

	const memberAction = membershipActions.find((value) => value === action);

	if (memberAction) {
		return { action: memberAction, userId };
	}

	if (action === 'role' && 'role' in payload) {
		const role = assignableRoles.find((value) => value === payload.role);

		if (role) {
			return { action, role, userId };
		}
	}

	throw new ValidationError('The membership action is invalid.');
}

/** Only an owner can grant or withdraw administrator rights. Owner transfer
 * is a separate operation. Repeating an invitation never restores access. */
export async function changeWorkspaceMember(
	db: SelectedSession,
	actor: AuthUser,
	change: WorkspaceChange,
) {
	if (!('afterCommit' in db)) {
		return db.transaction((transaction): Promise<boolean> =>
			changeWorkspaceMember(transaction, actor, change),
		);
	}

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
export async function acceptWorkspaceInvite(
	db: SelectedSession,
	user: AuthUser,
	tenantId?: number,
) {
	if (!user.emailVerifiedAt || user.isActive !== true) {
		throw new ForbiddenError('Verify your account before joining a workspace.');
	}

	const rows = await db.execute({
		text: `UPDATE workspace_memberships SET status = 'active'
			WHERE tenant_id = COALESCE($2, app_current_tenant_id()) AND user_id = $1 AND status = 'invited'
			RETURNING user_id`,
		params: [resolveUserId(user), tenantId ?? null],
	});

	return rows.length === 1;
}

/** Explicit application grants, independent of the platform administrator role. */
export type WorkspaceGrants = Readonly<Record<OrganizationMemberRole, readonly string[]>>;

/**
 * The workspace grants of the application's modules, by role: the owners' include the
 * administrators'. Every workspace role already receives the modules' member abilities.
 */
export type ModuleWorkspaceGrants = Readonly<Record<'owner' | 'admin', readonly string[]>>;

/** The modules that grant abilities to the platform `admin` role, each with those abilities. */
export type ModuleAdminGrants = readonly {
	readonly module: string;
	readonly abilities: readonly string[];
}[];

/**
 * Refuses a module's platform `admin` grants in an application with workspace grants. A request
 * there carries the selected workspace role's grants, never the platform role's, so such a grant
 * would reach no one. Elsewhere, in an application without workspace grants, it takes effect.
 */
export function refuseModuleAdminGrants(
	application: WorkspaceGrants | undefined,
	modules: ModuleAdminGrants | undefined,
): void {
	const ineffective = application ? modules?.find((grant) => grant.abilities.length) : undefined;

	if (ineffective) {
		const listed = ineffective.abilities.map((ability) => `"${ability}"`).join(', ');

		throw new TypeError(
			`Module "${ineffective.module}" grants ${listed} to the platform admin role, but the application uses workspace grants, so no workspace request carries them. Declare them under abilities.workspace.admin (workspace administrators and owners) or abilities.workspace.owner (owners only).`,
		);
	}
}

/**
 * The application's workspace grants with its modules' added. Refuses a module grant when the
 * application defines no workspace grants, since no workspace role would receive it, and an
 * ability that both the application's workspace grants and a module grant.
 */
export function withModuleWorkspaceGrants(
	application: WorkspaceGrants | undefined,
	modules: ModuleWorkspaceGrants | undefined,
): WorkspaceGrants | undefined {
	if (!modules || (!modules.owner.length && !modules.admin.length)) {
		return application;
	}

	if (!application) {
		throw new TypeError(
			"Modules grant workspace abilities, but the application defines no workspace grants; select workspace accounts or remove the modules' workspace abilities.",
		);
	}

	const own = new Set([...application.owner, ...application.admin, ...application.member]);

	const shared = [...modules.admin, ...modules.owner].find((ability) => own.has(ability));

	if (shared !== undefined) {
		throw new Error(
			`Ability "${shared}" is granted by a module and by the application's workspace grants; declare it in one place.`,
		);
	}

	return Object.freeze({
		owner: Object.freeze([...application.owner, ...modules.owner]),
		admin: Object.freeze([...application.admin, ...modules.admin]),
		member: application.member,
	});
}

export function createWorkspacePolicy(base: readonly string[], extra: WorkspaceGrants) {
	const snapshot = (additional: readonly string[]) => {
		const values = [...new Set([...base, ...additional])];

		if (values.some((value) => typeof value !== 'string' || !/^[\w][\w.:-]{0,99}$/.test(value))) {
			throw new TypeError('Workspace grants must name individual abilities.');
		}

		return Object.freeze(values);
	};

	const grants = Object.freeze({
		member: snapshot(extra.member),
		admin: snapshot(extra.admin),
		owner: snapshot(extra.owner),
	});

	// Before host selection an opaque credential can retain its explicit scopes.
	// workspaceAccess intersects them with just the selected live membership.
	const ceiling = [...new Set([...grants.member, ...grants.admin, ...grants.owner])];

	return Object.freeze({
		credentialCeiling: () => [...ceiling],
		abilities: (role: OrganizationMemberRole) => grants[role],
		async forIssuance(
			database: import('@getstrata/core/contracts/persistence').SelectedSession,
			tenantId: number,
			account: import('@getstrata/core/contracts/authUserDirectory').AuthUserRecord,
		) {
			const [membership] = await database.execute<{ role: OrganizationMemberRole }>({
				text: "SELECT role FROM workspace_memberships WHERE tenant_id = $1 AND user_id = $2 AND status = 'active'",
				params: [tenantId, account.id],
			});

			if (!membership) {
				return null;
			}

			return grants[
				account.mfa_enabled === true && account.email_verified_at ? membership.role : 'member'
			];
		},
	});
}

type WorkspaceExecution = { readonly tenant?: { readonly id: number } } & Pick<
	import('@getstrata/core/queue/job').JobContext,
	'actor' | 'database' | 'policy' | 'withTenantDatabase'
>;

/** Call with the verified job context or trusted command envelope and its ports.
 * Only identity and the dispatch-time ceiling cross the execution boundary.
 * Hold the account, membership and optional token locks through the business write. */
export async function runWorkspaceAction<T>(
	context: WorkspaceExecution,
	policy: ReturnType<typeof createWorkspacePolicy>,
	required: { role: OrganizationMemberRole; ability: string },
	work: (db: TransactionSession, user: AuthUser) => Promise<T>,
): Promise<T> {
	const { actor, tenant, database, policy: scope } = context;

	if (!scope || !tenant || actor?.kind !== 'principal') {
		throw new ForbiddenError('Workspace principal required.');
	}

	const { id, authVersion, abilities, tokenId } = actor.claims;

	if (
		typeof id !== 'number' ||
		!Number.isSafeInteger(id) ||
		id <= 0 ||
		typeof authVersion !== 'number' ||
		!Number.isSafeInteger(authVersion) ||
		authVersion < 0 ||
		(tokenId !== undefined &&
			(typeof tokenId !== 'number' || !Number.isSafeInteger(tokenId) || tokenId <= 0)) ||
		!Array.isArray(abilities) ||
		!abilities.includes(required.ability)
	) {
		throw new ForbiddenError('Dispatch did not authorize this action.');
	}

	const authorize = async (tx: TransactionSession) => {
		const user = await scope.run(tx, { kind: 'identifier', identifier: id }, async (account) => {
			const [row] = await account.execute<{ verified: Date | null; enrolled: boolean }>({
				text: `SELECT email_verified_at AS verified, (to_jsonb(u)->>'mfa_enabled')::boolean AS enrolled
       FROM users u WHERE id=$1 AND is_active AND auth_version=$2 FOR SHARE`,
				params: [id, authVersion],
			});

			if (!row) {
				throw new ForbiddenError('Account no longer authorizes this action.');
			}

			if (tokenId !== undefined) {
				const [token] = await account.execute({
					text: `SELECT 1 FROM api_tokens WHERE id=$1 AND tenant_id=$2 AND user_id=$3
        AND expires_at>clock_timestamp() AND abilities::jsonb ? $4 FOR SHARE`,
					params: [tokenId, tenant.id, id, required.ability],
				});

				if (!token) {
					throw new ForbiddenError('Token no longer authorizes this action.');
				}
			}

			return {
				id,
				isActive: true,
				authVersion,
				mfaEnabled: row.enrolled === true,
				emailVerifiedAt: row.verified,
				...(typeof tokenId === 'number' ? { tokenId } : {}),
				abilities: [required.ability],
			};
		});

		const role = await requireWorkspaceRole(tx, user, required.role);

		if (!policy.abilities(role).includes(required.ability)) {
			throw new ForbiddenError('Workspace ability required.');
		}

		return work(tx, user);
	};

	if (context.withTenantDatabase) {
		return context.withTenantDatabase(authorize);
	}

	if (!database) {
		throw new ForbiddenError('Workspace principal required.');
	}

	return scope.run(database, { kind: 'tenant', tenantId: tenant.id }, authorize);
}
