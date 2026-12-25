import { resolveUserId, roleAllows } from '@getstrata/core/auth/accessControl';
import type { AuthUser } from '@getstrata/core/auth/authContext';
import type { OrganizationMemberRole } from '@getstrata/core/contracts/membership';
import type { ExecutionPersistence, SelectedSession } from '@getstrata/core/contracts/persistence';
import { DB } from '@getstrata/core/database/model';
import type { TransactionSession } from '@getstrata/core/database/session';
import { ForbiddenError, HttpError, ValidationError } from '@getstrata/core/errors/http';
import {
	emailRule,
	maxLength,
	required,
	stringRule,
	validateObject,
} from '@getstrata/core/validation/rules';

import type { MetadataPorts } from './persistenceContracts';

export { resolveMembershipService } from '@getstrata/core/auth/membershipService';

type ActiveMembership = { organization_id: number; role: OrganizationMemberRole };

/** Read the account's live grants once, before business database access begins. */
export function workspaceMetadata(
	ports: ExecutionPersistence,
	workspaceAbilities: MetadataPorts['workspaceAbilities'],
) {
	return {
		workspaceAbilities,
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

/**
 * The current workspace's active membership of one account: what both a role check and a member
 * reference mean by "member".
 */
const ACTIVE_MEMBERSHIP = `SELECT role FROM workspace_memberships
	WHERE tenant_id = app_current_tenant_id() AND user_id = $1 AND status = 'active'`;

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
		text: `${ACTIVE_MEMBERSHIP}\n\tFOR SHARE`,
		params: [resolveUserId(actor)],
	});

	const assured = actor.mfaEnabled === true && Boolean(actor.emailVerifiedAt);

	const role = assured ? row?.role : row && 'member';

	if (!role || !roleAllows(role, minimum)) {
		throw new ForbiddenError('Active workspace role required.');
	}

	return role;
}

/** `workspace_memberships.user_id` is INTEGER: anything else names no account. */
function accountId(value: unknown): number | undefined {
	const id =
		typeof value === 'number' || (typeof value === 'string' && /^[1-9][0-9]*$/.test(value))
			? Number(value)
			: 0;

	return Number.isInteger(id) && id > 0 && id <= 2_147_483_647 ? id : undefined;
}

// Row-level security shows a member from another home workspace only to a query that names it,
// so the account is read with its id as the identifier, which is then put back.
const NAME_ACCOUNT = `SELECT current_setting('app.bypass_identifier', true) AS previous,
	set_config('app.bypass_identifier', $1, true)`;

const ACTIVE_ACCOUNT = 'SELECT 1 FROM users WHERE id = $1 AND is_active';

const RESTORE_IDENTIFIER = `SELECT set_config('app.bypass_identifier', $1, true)`;

async function activeMemberAccount(db: TransactionSession, userId: number): Promise<boolean> {
	const memberships = await db.execute({ text: ACTIVE_MEMBERSHIP, params: [userId] });

	if (memberships.length !== 1) {
		return false;
	}

	const [named] = await db.execute<{ previous: string | null }>({
		text: NAME_ACCOUNT,
		params: [String(userId)],
	});

	const accounts = await db.execute({ text: ACTIVE_ACCOUNT, params: [userId] });

	await db.execute({ text: RESTORE_IDENTIFIER, params: [named?.previous ?? ''] });

	return accounts.length === 1;
}

/**
 * A `databaseRules()` rule for a column that references an account: the value must be the id of
 * an active account with an active membership of the current workspace. Every other value, a
 * malformed one included, gets the same message. Account ids are integers only, as
 * `workspace_memberships.user_id` is. For workspace (RLS) tenancy only, and it locks no row, so
 * a membership may end before the write it guards commits.
 */
export function activeWorkspaceMember(text = 'The selected value does not exist.') {
	return async (value: unknown): Promise<string | undefined> => {
		const userId = accountId(value);

		return userId !== undefined && (await DB.transaction((db) => activeMemberAccount(db, userId)))
			? undefined
			: text;
	};
}

const memberActions = ['remove', 'suspend', 'resume'] as const;

const assignableRoles = ['admin', 'member'] as const;

const userIdSchema = Object.freeze({
	type: 'integer',
	minimum: 1,
	maximum: Number.MAX_SAFE_INTEGER,
});

const inviteeRules = { email: [required(), stringRule(), maxLength(254), emailRule()] } as const;

const invitationActions = ['invite', 'revoke'] as const;

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

/** How long a workspace invitation can be accepted. */
export const WORKSPACE_INVITATION_DAYS = 7;

/** The window in which one address is mailed at most once. */
export const WORKSPACE_INVITATION_MAIL_WINDOW_SECONDS = 3600;

/** How long an address waits after a delivery that failed. */
export const WORKSPACE_INVITATION_MAIL_RETRY_SECONDS = 300;

/** The addresses one workspace can mail within the window. */
export const WORKSPACE_INVITATION_MAIL_LIMIT = 50;

const emailSchema = Object.freeze({ type: 'string', format: 'email', maxLength: 254 });

const invitationIdSchema = Object.freeze({ type: 'string', format: 'uuid' });

export const workspaceChangeSchema = {
	oneOf: [
		{
			type: 'object',
			properties: {
				action: { const: 'invite' },
				email: emailSchema,
				role: { enum: [...assignableRoles] },
			},
			required: ['action', 'email'],
		},
		{
			type: 'object',
			properties: { action: { const: 'revoke' }, email: emailSchema },
			required: ['action', 'email'],
		},
		{
			type: 'object',
			properties: { action: { const: 'revoke' }, invitationId: invitationIdSchema },
			required: ['action', 'invitationId'],
		},
		{
			type: 'object',
			properties: { action: { enum: [...memberActions] }, userId: userIdSchema },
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

type AssignableRole = (typeof assignableRoles)[number];

/**
 * A change to the workspace. Invitations name the account's email lookup, never its id;
 * `storedEmail` is the address as accounts store it, kept so administrators can list it.
 */
type WorkspaceChange =
	| { action: 'invite'; emailLookup: string; storedEmail: string; role: AssignableRole }
	| { action: 'revoke'; emailLookup: string }
	| { action: 'revoke'; invitationId: string }
	| { action: 'role'; userId: number; role: AssignableRole }
	| { action: (typeof memberActions)[number]; userId: number };

/** What an administrator asks for. The transport turns an email into its lookup. */
export type WorkspaceCommand =
	| { action: 'invite'; email: string; role: AssignableRole }
	| { action: 'revoke'; email: string }
	| { action: 'revoke'; invitationId: string }
	| Extract<WorkspaceChange, { userId: number }>;

/** Validate a workspace administration command at the transport boundary. */
export function parseWorkspaceChange(payload: unknown): WorkspaceCommand {
	const invitation =
		payload && typeof payload === 'object' && 'action' in payload
			? invitationActions.find((value) => value === payload.action)
			: undefined;

	// An invitation whose address cannot be read is revoked by its own id.
	if (invitation === 'revoke' && payload && typeof payload === 'object') {
		if ('invitationId' in payload) {
			const { invitationId } = payload;

			if ('email' in payload || typeof invitationId !== 'string' || !UUID.test(invitationId)) {
				throw new ValidationError('Name an invitation by its email or its id.');
			}

			return { action: invitation, invitationId };
		}
	}

	if (invitation) {
		const { email } = validateObject(payload, inviteeRules);

		if (invitation === 'revoke') {
			return { action: invitation, email };
		}

		const requested = payload && typeof payload === 'object' && 'role' in payload;

		const role = requested ? assignableRoles.find((value) => value === payload.role) : 'member';

		if (!role) {
			throw new ValidationError('The membership action is invalid.');
		}

		return { action: invitation, email, role };
	}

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

	const memberAction = memberActions.find((value) => value === action);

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

async function requireWorkspaceManager(db: TransactionSession, actor: AuthUser) {
	const role = await requireWorkspaceRole(db, actor, 'admin');

	if (actor.tokenId !== undefined && !actor.abilities?.includes('workspace:manage')) {
		throw new ForbiddenError('Workspace management ability required.');
	}

	return role;
}

/** Expired invitations are removed by the operations that meet them; nothing is scheduled. */
async function purgeExpiredInvitations(db: TransactionSession, tenantId: number | null = null) {
	await db.execute({
		text: `DELETE FROM workspace_invitations
			WHERE tenant_id = COALESCE($1::integer, app_current_tenant_id())
				AND expires_at <= clock_timestamp()`,
		params: [tenantId],
	});
}

/**
 * Removes the mail claims whose window has passed. Only a workspace's own scope reads them, so
 * inviting and listing do this and accepting an invitation cannot.
 */
async function purgeLapsedMailClaims(db: TransactionSession) {
	await db.execute({
		text: `DELETE FROM workspace_invitation_mail
			WHERE tenant_id = app_current_tenant_id()
				AND sent_at <= clock_timestamp() - make_interval(secs => $1)`,
		params: [WORKSPACE_INVITATION_MAIL_WINDOW_SECONDS],
	});
}

/**
 * Claims the invitation mail of an address: false when it was mailed within the window. The
 * claim outlives a revoked invitation, so inviting again cannot send more mail.
 */
async function claimInvitationMail(db: TransactionSession, emailLookup: string) {
	// Serializes the invitations of one workspace, so concurrent requests cannot pass the limit.
	await db.execute({
		text: `SELECT pg_advisory_xact_lock(hashtext('workspace_invitations'), app_current_tenant_id())`,
		params: [],
	});

	const sent = await db.execute<{ email_lookup: string }>({
		text: `SELECT email_lookup FROM workspace_invitation_mail
			WHERE tenant_id = app_current_tenant_id()`,
		params: [],
	});

	if (sent.some((row) => row.email_lookup === emailLookup)) {
		return false;
	}

	if (sent.length >= WORKSPACE_INVITATION_MAIL_LIMIT) {
		throw new HttpError(429, 'Too many workspace invitations. Try again later.');
	}

	await db.execute({
		text: `INSERT INTO workspace_invitation_mail (tenant_id, email_lookup, sent_at)
			VALUES (app_current_tenant_id(), $1, clock_timestamp())`,
		params: [emailLookup],
	});

	return true;
}

/**
 * Shortens the mail claim of an address whose invitation email was not handed over, so it
 * lapses after the retry delay. Until then it counts toward the workspace's limit, which
 * keeps a refused address from being retried without bound.
 */
export async function delayInvitationMail(db: TransactionSession, emailLookup: string) {
	await db.execute({
		text: `UPDATE workspace_invitation_mail
			SET sent_at = clock_timestamp() - make_interval(secs => $2)
			WHERE tenant_id = app_current_tenant_id() AND email_lookup = $1`,
		params: [
			emailLookup,
			WORKSPACE_INVITATION_MAIL_WINDOW_SECONDS - WORKSPACE_INVITATION_MAIL_RETRY_SECONDS,
		],
	});
}

/** The pending invitations of the current workspace, for its administrators and owners. */
export async function listWorkspaceInvitations(
	db: SelectedSession,
	actor: AuthUser,
): Promise<
	{ id: string; storedEmail: string; role: AssignableRole; invitedAt: Date; expiresAt: Date }[]
> {
	if (!('afterCommit' in db)) {
		return db.transaction((transaction) => listWorkspaceInvitations(transaction, actor));
	}

	await requireWorkspaceManager(db, actor);
	await purgeExpiredInvitations(db);
	await purgeLapsedMailClaims(db);

	const rows = await db.execute<{
		id: string;
		email: string;
		role: AssignableRole;
		created_at: Date;
		expires_at: Date;
	}>({
		text: `SELECT id, email, role, created_at, expires_at FROM workspace_invitations
			WHERE tenant_id = app_current_tenant_id()
			ORDER BY created_at, email_lookup`,
		params: [],
	});

	return rows.map((row) => ({
		id: row.id,
		storedEmail: row.email,
		role: row.role,
		invitedAt: row.created_at,
		expiresAt: row.expires_at,
	}));
}

/** Only an owner can grant or withdraw administrator rights. Owner transfer
 * is a separate operation.
 *
 * An invitation is recorded by email lookup whether or not an account exists, so the
 * result says nothing about accounts. Repeating it never restores a suspended member.
 * Removing a member voids the earlier invitations that account could accept; an
 * invitation to another address of the same person stands until it is revoked.
 *
 * Resolves to false when a change applied to nothing. For an invitation, which is always
 * recorded, it resolves to whether the address is due an invitation email. */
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

	const role = await requireWorkspaceManager(db, actor);

	if (change.action === 'invite') {
		if (change.role === 'admin' && role !== 'owner') {
			throw new ForbiddenError('Workspace change is not permitted.');
		}

		await purgeExpiredInvitations(db);
		await purgeLapsedMailClaims(db);

		const mailDue = await claimInvitationMail(db, change.emailLookup);

		const recorded = await db.execute({
			text: `INSERT INTO workspace_invitations
					(tenant_id, email_lookup, email, role, created_at, expires_at)
				VALUES (app_current_tenant_id(), $1, $2, $3, clock_timestamp(),
					clock_timestamp() + make_interval(days => $4))
				ON CONFLICT (tenant_id, email_lookup)
				DO UPDATE SET email = EXCLUDED.email, role = EXCLUDED.role,
					created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at
					WHERE workspace_invitations.role = 'member' OR $5 = 'owner'
				RETURNING email_lookup`,
			params: [
				change.emailLookup,
				change.storedEmail,
				change.role,
				WORKSPACE_INVITATION_DAYS,
				role,
			],
		});

		if (recorded.length !== 1) {
			throw new ForbiddenError('Workspace change is not permitted.');
		}

		return mailDue;
	}

	if (change.action === 'revoke') {
		// No invitation has a malformed id, and PostgreSQL refuses to compare one.
		if ('invitationId' in change && !UUID.test(change.invitationId)) {
			return false;
		}

		const [column, value] =
			'invitationId' in change ? ['id', change.invitationId] : ['email_lookup', change.emailLookup];

		const revoked = await db.execute({
			text: `DELETE FROM workspace_invitations
				WHERE tenant_id = app_current_tenant_id() AND ${column} = $1
					AND (role = 'member' OR $2 = 'owner')
				RETURNING email_lookup`,
			params: [value, role],
		});

		return revoked.length === 1;
	}

	if (resolveUserId(actor) === change.userId || (change.action === 'role' && role !== 'owner')) {
		throw new ForbiddenError('Workspace change is not permitted.');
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

	if (change.action === 'remove' && rows.length === 1) {
		await db.execute({
			text: `INSERT INTO workspace_removals (tenant_id, user_id, removed_at)
				VALUES (app_current_tenant_id(), $1, clock_timestamp())
				ON CONFLICT (tenant_id, user_id) DO UPDATE SET removed_at = EXCLUDED.removed_at`,
			params: [change.userId],
		});
	}

	return rows.length === 1;
}

/** The accepting principal must already be signed in to the shared account. */
export async function acceptWorkspaceInvite(
	db: SelectedSession,
	user: AuthUser,
	tenantId?: number,
) {
	if (!user.emailVerifiedAt || user.isActive !== true) {
		throw new ForbiddenError(
			'Verify your account before joining a workspace.',
			undefined,
			'email_unverified',
		);
	}

	if (!('afterCommit' in db)) {
		return db.transaction((transaction): Promise<boolean> =>
			acceptWorkspaceInvite(transaction, user, tenantId),
		);
	}

	const params = [resolveUserId(user), tenantId ?? null];

	await purgeExpiredInvitations(db, tenantId ?? null);

	// An invitation recorded for this account's own email, newer than any removal. One statement
	// consumes it and creates the membership, so a revocation either precedes both or finds
	// nothing. An active or suspended membership is left alone: PostgreSQL refuses, not skips, a
	// conflicting row the identity policy may not update.
	const invited = await db.execute({
		text: `WITH consumed AS (
				DELETE FROM workspace_invitations i USING users u
				WHERE u.id = $1 AND u.email_lookup = i.email_lookup
					AND i.tenant_id = COALESCE($2, app_current_tenant_id())
					AND i.expires_at > clock_timestamp()
					AND NOT EXISTS (
						SELECT 1 FROM workspace_removals r
						WHERE r.tenant_id = i.tenant_id AND r.user_id = u.id AND r.removed_at >= i.created_at
					)
					AND NOT EXISTS (
						SELECT 1 FROM workspace_memberships m
						WHERE m.tenant_id = i.tenant_id AND m.user_id = u.id AND m.status <> 'invited'
					)
				RETURNING i.tenant_id, i.role
			)
			INSERT INTO workspace_memberships (tenant_id, user_id, role, status)
			SELECT tenant_id, $1, role, 'active' FROM consumed
			ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = EXCLUDED.role, status = 'active'
				WHERE workspace_memberships.status = 'invited'
			RETURNING user_id`,
		params,
	});

	// A registration or single sign-on can also leave the account's own membership pending.
	const rows = invited.length
		? invited
		: await db.execute({
				text: `UPDATE workspace_memberships SET status = 'active'
					WHERE tenant_id = COALESCE($2, app_current_tenant_id()) AND user_id = $1
						AND status = 'invited'
					RETURNING user_id`,
				params,
			});

	if (rows.length !== 1) {
		return false;
	}

	await db.execute({
		text: `DELETE FROM workspace_invitations
			WHERE tenant_id = COALESCE($2, app_current_tenant_id())
				AND email_lookup = (SELECT email_lookup FROM users WHERE id = $1)`,
		params,
	});

	return true;
}

const MANAGE_WORKSPACE = 'workspace:manage';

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
 * Refuses a module's platform `admin` grants in an application with workspace roles. A request
 * there carries the selected workspace role's grants, never the platform role's, so such a grant
 * would reach no one. Elsewhere it takes effect.
 */
export function refuseModuleAdminGrants(
	application: WorkspaceGrants | undefined,
	modules: ModuleAdminGrants | undefined,
): void {
	const ineffective = application ? modules?.find((grant) => grant.abilities.length) : undefined;

	if (ineffective) {
		const listed = ineffective.abilities.map((ability) => `"${ability}"`).join(', ');

		throw new TypeError(
			`Module "${ineffective.module}" grants ${listed} to the platform admin role, but the application uses workspace roles (tenancy "rls"), so no workspace request carries them. Declare them under abilities.workspace.admin (workspace administrators and owners) or abilities.workspace.owner (owners only).`,
		);
	}
}

/**
 * The application's workspace grants with its modules' added. Refuses a module grant when there
 * are no workspace roles to receive it, and an ability that a module grants and the application's
 * workspace roles already hold.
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
			'Modules grant workspace abilities, but there are no workspace roles to receive them: those need accounts and tenancy "rls". Select account models and guards, or remove abilities.workspace from the modules.',
		);
	}

	const own = new Set([
		MANAGE_WORKSPACE,
		...application.owner,
		...application.admin,
		...application.member,
	]);

	const shared = [...modules.admin, ...modules.owner].find((ability) => own.has(ability));

	if (shared !== undefined) {
		throw new Error(
			`Ability "${shared}" is granted by a module and already by the application, through workspaceGrants or because owners and administrators always hold "${MANAGE_WORKSPACE}"; declare it in one place.`,
		);
	}

	return Object.freeze({
		owner: Object.freeze([...application.owner, ...modules.owner]),
		admin: Object.freeze([...application.admin, ...modules.admin]),
		member: application.member,
	});
}

export function createWorkspacePolicy(
	base: readonly string[],
	extra: WorkspaceGrants,
	/** What the framework's features add to each role that has `workspace:manage`. */
	managing: readonly string[] = [],
) {
	const snapshot = (additional: readonly string[]) => {
		const values = [
			...new Set([
				...base,
				...additional,
				...(additional.includes(MANAGE_WORKSPACE) ? managing : []),
			]),
		];

		if (values.some((value) => typeof value !== 'string' || !/^[\w][\w.:-]{0,99}$/.test(value))) {
			throw new TypeError('Workspace grants must name individual abilities.');
		}

		return Object.freeze(values);
	};

	// Owners and administrators always manage their workspace; `extra` only adds to that.
	const grants = Object.freeze({
		member: snapshot(extra.member),
		admin: snapshot([MANAGE_WORKSPACE, ...extra.admin]),
		owner: snapshot([MANAGE_WORKSPACE, ...extra.owner]),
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
