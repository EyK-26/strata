import { roleAllows } from '#core/auth/accessControl';
import type { AuthUser } from '#core/auth/authContext';
import type { WorkspaceRole } from '#core/contracts/membership';
import type { ExecutionPersistence, SelectedSession } from '#core/contracts/persistence';
import { DB } from '#core/database/model';
import type { TransactionSession } from '#core/database/session';
import { ForbiddenError, HttpError, ValidationError } from '#core/errors/http';
import { rule, validateObject } from '#core/validation/rules';

import { readStored } from './auth/accountDirectory';
import { inAccountScope, inWorkspaceScope } from './auth/accountScope';
import type { MetadataPorts } from './persistenceContracts';

type ActiveMembership = { workspace_id: number; role: WorkspaceRole };

/** Read the account's live grants once, before business database access begins. */
export function workspaceMetadata(
	ports: ExecutionPersistence,
	workspaceAbilities: MetadataPorts['workspaceAbilities'],
) {
	return {
		workspaceAbilities,
		memberships(user: AuthUser) {
			const userId = user.id;

			const tokenId = user.tokenId;

			return ports.policy.run(ports.database, { kind: 'identifier', identifier: userId }, (db) =>
				db.execute<ActiveMembership>({
					text: `SELECT m.workspace_id, m.role
						FROM workspace_memberships m
						WHERE m.user_id = $1 AND m.status = 'active'${
							tokenId === undefined
								? ''
								: ` AND EXISTS (
									SELECT 1 FROM api_tokens t
									WHERE t.id = $2 AND t.user_id = m.user_id AND t.workspace_id = m.workspace_id
										AND t.expires_at > NOW()
								)`
						}`,
					params: tokenId === undefined ? [userId] : [userId, tokenId],
				}),
			);
		},
	};
}

/** Use inside a workspace transaction. The actor comes from the authenticated
 * request or a trusted command/job envelope, never the action payload. */
export async function requireWorkspaceRole(
	db: TransactionSession,
	actor: AuthUser,
	minimum: WorkspaceRole = 'member',
) {
	if (actor.isActive !== true) {
		throw new ForbiddenError('Active account required.');
	}

	const [row] = await db.execute<{ role: WorkspaceRole }>({
		text: `SELECT role FROM workspace_memberships
			WHERE workspace_id = app_current_workspace_id() AND user_id = $1 AND status = 'active'
			FOR SHARE`,
		params: [actor.id],
	});

	const assured = actor.mfaEnabled === true && Boolean(actor.emailVerifiedAt);

	const role = assured ? row?.role : row && 'member';

	if (!role || !roleAllows(role, minimum)) {
		throw new ForbiddenError('Active workspace role required.');
	}

	return role;
}

/** `workspace_memberships.user_id` is INTEGER: anything else names no account. */
export function accountId(value: unknown): number | undefined {
	const id =
		typeof value === 'number' || (typeof value === 'string' && /^[1-9][0-9]*$/.test(value))
			? Number(value)
			: 0;

	return Number.isInteger(id) && id > 0 && id <= 2_147_483_647 ? id : undefined;
}

async function activeMemberAccount(db: SelectedSession, userId: number): Promise<boolean> {
	const accounts = await db.execute({
		text: `SELECT 1 FROM workspace_memberships m JOIN users u ON u.id = m.user_id
			WHERE m.workspace_id = app_current_workspace_id() AND m.user_id = $1 AND m.status = 'active'
				AND u.is_active`,
		params: [userId],
	});

	return accounts.length === 1;
}

/** The membership that open registration through single sign-on leaves for the account to accept. */
export async function addPendingMember(
	db: SelectedSession,
	workspaceId: number,
	userId: number,
): Promise<void> {
	await inWorkspaceScope(db, workspaceId, () =>
		db.execute({
			text: "INSERT INTO workspace_memberships (workspace_id, user_id, role, status) VALUES ($1, $2, 'member', 'invited')",
			params: [workspaceId, userId],
		}),
	);
}

/**
 * A `databaseRules()` rule for a column that references an account: the value must be the id of
 * an active account with an active membership of the current workspace. Every other value, a
 * malformed one included, gets the same message. Account ids are integers only, as
 * `workspace_memberships.user_id` is. Only in an application with workspaces, and it locks no row, so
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

const inviteeRules = {
	email: [rule.required(), rule.string(), rule.maxLength(254), rule.email()],
} as const;

const invitationActions = ['invite', 'revoke'] as const;

export const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

/** How long a workspace invitation can be accepted. */
export const WORKSPACE_INVITATION_DAYS = 7;

/** The window in which one address is mailed at most once. */
const WORKSPACE_INVITATION_MAIL_WINDOW_SECONDS = 3600;

/** How long an address waits after a delivery that failed. */
const WORKSPACE_INVITATION_MAIL_RETRY_SECONDS = 300;

/** The addresses one workspace can mail within the window. */
const WORKSPACE_INVITATION_MAIL_LIMIT = 50;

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

/**
 * An invitation that is over stays until its mail window has passed, so that inviting again
 * cannot send more mail. Removed by the operations that meet them; nothing is scheduled.
 */
async function purgeInvitations(db: TransactionSession) {
	// Before the delete, or two invitations deadlock. It also keeps concurrent requests within the
	// mail limit.
	await db.execute({
		text: `SELECT pg_advisory_xact_lock(hashtext('workspace_invitations'), app_current_workspace_id())`,
		params: [],
	});

	await db.execute({
		text: `DELETE FROM workspace_invitations
			WHERE workspace_id = app_current_workspace_id() AND expires_at <= clock_timestamp()
				AND (mailed_at IS NULL OR mailed_at <= clock_timestamp() - make_interval(secs => $1))`,
		params: [WORKSPACE_INVITATION_MAIL_WINDOW_SECONDS],
	});
}

/** Whether an address is due an invitation mail: not when it was mailed within the window. */
async function invitationMailDue(db: TransactionSession, emailLookup: string) {
	const sent = await db.execute<{ email_lookup: string }>({
		text: `SELECT email_lookup FROM workspace_invitations
			WHERE workspace_id = app_current_workspace_id()
				AND mailed_at > clock_timestamp() - make_interval(secs => $1)`,
		params: [WORKSPACE_INVITATION_MAIL_WINDOW_SECONDS],
	});

	if (sent.some((row) => row.email_lookup === emailLookup)) {
		return false;
	}

	if (sent.length >= WORKSPACE_INVITATION_MAIL_LIMIT) {
		throw new HttpError(429, 'Too many workspace invitations. Try again later.');
	}

	return true;
}

/**
 * Shortens the mail window of an address whose invitation email was not handed over, so it
 * lapses after the retry delay. Until then it counts toward the workspace's limit, which
 * keeps a refused address from being retried without bound.
 */
export async function delayInvitationMail(db: TransactionSession, emailLookup: string) {
	await db.execute({
		text: `UPDATE workspace_invitations
			SET mailed_at = clock_timestamp() - make_interval(secs => $2)
			WHERE workspace_id = app_current_workspace_id() AND email_lookup = $1`,
		params: [
			emailLookup,
			WORKSPACE_INVITATION_MAIL_WINDOW_SECONDS - WORKSPACE_INVITATION_MAIL_RETRY_SECONDS,
		],
	});
}

/**
 * The pending invitations of the current workspace, for its administrators and owners: `limit` of
 * them after the id `after`. Ids are in the order in which the addresses were first invited, and
 * inviting one again keeps its id.
 */
export async function listWorkspaceInvitations(
	db: SelectedSession,
	actor: AuthUser,
	page: { readonly after?: string; readonly limit: number },
): Promise<
	{ id: string; storedEmail: string; role: AssignableRole; invitedAt: Date; expiresAt: Date }[]
> {
	if (!('afterCommit' in db)) {
		return db.transaction((transaction) => listWorkspaceInvitations(transaction, actor, page));
	}

	await requireWorkspaceManager(db, actor);
	await purgeInvitations(db);

	const rows = await db.execute<{
		id: string;
		email: string;
		role: AssignableRole;
		created_at: Date;
		expires_at: Date;
	}>({
		text: `SELECT id, email, role, created_at, expires_at FROM workspace_invitations
			WHERE workspace_id = app_current_workspace_id() AND expires_at > clock_timestamp()
				AND ($1::uuid IS NULL OR id > $1::uuid)
			ORDER BY id LIMIT $2`,
		params: [page.after ?? null, page.limit],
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
 * recorded, it resolves to its id when the address is due an invitation email. */
export async function changeWorkspaceMember(
	db: SelectedSession,
	actor: AuthUser,
	change: WorkspaceChange,
) {
	if (!('afterCommit' in db)) {
		return db.transaction((transaction): Promise<boolean | string> =>
			changeWorkspaceMember(transaction, actor, change),
		);
	}

	const role = await requireWorkspaceManager(db, actor);

	if (change.action === 'invite') {
		if (change.role === 'admin' && role !== 'owner') {
			throw new ForbiddenError('Workspace change is not permitted.');
		}

		await purgeInvitations(db);

		const mailDue = await invitationMailDue(db, change.emailLookup);

		// One row per address, so its id, and with it a mailed link, serves whatever is open.
		const recorded = await db.execute<{ id: string }>({
			text: `INSERT INTO workspace_invitations
					(workspace_id, email_lookup, email, role, created_at, expires_at, mailed_at)
				VALUES (app_current_workspace_id(), $1, $2, $3, clock_timestamp(),
					clock_timestamp() + make_interval(days => $4),
					CASE WHEN $6::boolean THEN clock_timestamp() END)
				ON CONFLICT (workspace_id, email_lookup)
				DO UPDATE SET email = EXCLUDED.email, role = EXCLUDED.role,
					created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at,
					mailed_at = COALESCE(EXCLUDED.mailed_at, workspace_invitations.mailed_at)
					WHERE workspace_invitations.role = 'member' OR $5 = 'owner'
						OR workspace_invitations.expires_at <= clock_timestamp()
				RETURNING id`,
			params: [
				change.emailLookup,
				change.storedEmail,
				change.role,
				WORKSPACE_INVITATION_DAYS,
				role,
				mailDue,
			],
		});

		const [invitation] = recorded;

		if (!invitation) {
			throw new ForbiddenError('Workspace change is not permitted.');
		}

		return mailDue && invitation.id;
	}

	if (change.action === 'revoke') {
		// No invitation has a malformed id, and PostgreSQL refuses to compare one.
		if ('invitationId' in change && !UUID.test(change.invitationId)) {
			return false;
		}

		const [column, value] =
			'invitationId' in change ? ['id', change.invitationId] : ['email_lookup', change.emailLookup];

		const revoked = await db.execute({
			text: `UPDATE workspace_invitations SET expires_at = clock_timestamp()
				WHERE workspace_id = app_current_workspace_id() AND ${column} = $1
					AND (role = 'member' OR $2 = 'owner') AND expires_at > clock_timestamp()
				RETURNING email_lookup`,
			params: [value, role],
		});

		return revoked.length === 1;
	}

	if (actor.id === change.userId || (change.action === 'role' && role !== 'owner')) {
		throw new ForbiddenError('Workspace change is not permitted.');
	}

	const target = `workspace_id = app_current_workspace_id() AND user_id = $1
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
			return inAccountScope(db, change.userId, async () => {
				// The account first, as accepting an invitation and issuing a token lock it. Without
				// the lock nothing goes on: whoever became a member since is not removed.
				const locked = await db.execute({
					text: `SELECT 1 FROM users WHERE id = $1
						AND EXISTS (SELECT 1 FROM workspace_memberships WHERE ${target})
						FOR NO KEY UPDATE`,
					params,
				});

				if (!locked.length) {
					return false;
				}

				const removed = await db.execute({
					text: `WITH removed AS (
							DELETE FROM workspace_memberships WHERE ${target} RETURNING workspace_id, user_id
						)
						INSERT INTO workspace_removals (workspace_id, user_id, removed_at)
						SELECT workspace_id, user_id, clock_timestamp() FROM removed
						ON CONFLICT (workspace_id, user_id) DO UPDATE SET removed_at = EXCLUDED.removed_at
						RETURNING user_id`,
					params,
				});

				return removed.length === 1;
			});
		default:
			throw new TypeError('Unknown workspace change.');
	}

	const rows = await db.execute({ text: `${text} RETURNING user_id`, params });

	return rows.length === 1;
}

/** Where a signed-in account stands with the workspace's invitations. */
export type WorkspaceInvitationStanding = 'invited' | 'member' | 'none';

/** The stored address of the open invitation of the workspace with this id or email lookup. */
export async function findOpenInvitation(
	db: SelectedSession,
	workspaceId: number,
	idOrLookup: string,
): Promise<string | undefined> {
	const [row] = await db.execute<{ email: string }>({
		text: `SELECT email FROM workspace_invitations
			WHERE workspace_id = $1 AND (id::text = $2 OR email_lookup = $2)
				AND expires_at > clock_timestamp()`,
		params: [workspaceId, idOrLookup],
	});

	return row?.email;
}

/** A member of the current workspace, as `services.workspaces.members()` lists them. */
export interface WorkspaceMember {
	readonly id: number;
	readonly name: string;
	/** Null when the current keys cannot read the stored address. */
	readonly email: string | null;
	readonly role: WorkspaceRole;
	readonly status: 'invited' | 'active' | 'suspended';
	/** False for a deactivated account, which cannot sign in. */
	readonly active: boolean;
}

/** How the stored forms of an account's columns are read, where they are encrypted. */
export interface StoredAccountColumns {
	revealName(stored: string): string;
	revealEmail(stored: string): string;
}

/** Which members of the current workspace to read. */
export interface WorkspaceMemberPage {
	/** The id of the last member already read. */
	readonly after?: number;
	/** 100 by default, at most 1,000. */
	readonly limit?: number;
}

/** The memberships are chosen first, so a page reads the accounts of its own members alone. */
async function readMembers(
	db: SelectedSession,
	columns: StoredAccountColumns,
	selection: string,
	params: readonly number[],
): Promise<WorkspaceMember[]> {
	const rows = await db.execute<{
		id: number;
		name: string;
		email: string;
		role: WorkspaceRole;
		status: WorkspaceMember['status'];
		active: boolean;
	}>({
		text: `SELECT u.id, u.name, u.email, m.role, m.status, u.is_active AS active
			FROM (
				SELECT user_id, role, status FROM workspace_memberships
				WHERE workspace_id = app_current_workspace_id() AND ${selection}
			) m JOIN users u ON u.id = m.user_id ORDER BY m.user_id`,
		params,
	});

	return rows.map(({ id, name, email, role, status, active }) => ({
		id,
		name: readStored((stored) => columns.revealName(stored), name) ?? '',
		email: readStored((stored) => columns.revealEmail(stored), email),
		role,
		status,
		active,
	}));
}

/** Members of the current workspace, ordered by their id: a name may be stored encrypted. */
export async function listWorkspaceMembers(
	db: SelectedSession,
	columns: StoredAccountColumns,
	{ after = 0, limit = 100 }: WorkspaceMemberPage = {},
): Promise<WorkspaceMember[]> {
	if (!Number.isSafeInteger(after) || after < 0) {
		throw new RangeError('after must be the id of a member.');
	}

	if (!Number.isInteger(limit) || limit < 1 || limit > 1_000) {
		throw new RangeError('limit must be an integer from 1 to 1000.');
	}

	return readMembers(db, columns, 'user_id > $1::bigint ORDER BY user_id LIMIT $2', [after, limit]);
}

/** One member of the current workspace, or null when the account is none. */
export async function findWorkspaceMember(
	db: SelectedSession,
	columns: StoredAccountColumns,
	id: number,
): Promise<WorkspaceMember | null> {
	const userId = accountId(id);

	const [member] =
		userId === undefined ? [] : await readMembers(db, columns, 'user_id = $1', [userId]);

	return member ?? null;
}

/** An invitation `i` still stands for account `u`: unexpired and newer than any removal. */
const STANDING_INVITATION = `i.expires_at > clock_timestamp()
	AND NOT EXISTS (
		SELECT 1 FROM workspace_removals r
		WHERE r.workspace_id = i.workspace_id AND r.user_id = u.id AND r.removed_at >= i.created_at
	)`;

/** What accepting would find for this account, without changing anything. */
export async function workspaceInvitationStanding(
	db: SelectedSession,
	userId: number,
	workspaceId: number,
): Promise<WorkspaceInvitationStanding> {
	const [row] = await db.execute<{ status: string | null; invited: boolean }>({
		text: `SELECT (SELECT status FROM workspace_memberships
					WHERE workspace_id = $2 AND user_id = $1) AS status,
				EXISTS (
					SELECT 1 FROM workspace_invitations i JOIN users u ON u.email_lookup = i.email_lookup
					WHERE u.id = $1 AND i.workspace_id = $2 AND ${STANDING_INVITATION}
				) AS invited`,
		params: [userId, workspaceId],
	});

	if (row?.status === 'active') {
		return 'member';
	}

	// A suspended membership is not restored by an invitation.
	return row?.status === 'invited' || (!row?.status && row?.invited) ? 'invited' : 'none';
}

/** The accepting principal must already be signed in to the shared account. */
export async function acceptWorkspaceInvite(
	db: SelectedSession,
	user: AuthUser,
	workspaceId?: number,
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
			acceptWorkspaceInvite(transaction, user, workspaceId),
		);
	}

	const params = [user.id, workspaceId ?? null];

	// An invitation recorded for this account's own email, newer than any removal. One statement
	// ends it and creates the membership, so a revocation either precedes both or finds
	// nothing. An active or suspended membership is left alone: PostgreSQL refuses, not skips, a
	// conflicting row the identity policy may not update.
	const invited = await db.execute({
		text: `WITH consumed AS (
				UPDATE workspace_invitations i SET expires_at = clock_timestamp() FROM users u
				WHERE u.id = $1 AND u.email_lookup = i.email_lookup
					AND i.workspace_id = COALESCE($2, app_current_workspace_id())
					AND ${STANDING_INVITATION}
					AND NOT EXISTS (
						SELECT 1 FROM workspace_memberships m
						WHERE m.workspace_id = i.workspace_id AND m.user_id = u.id AND m.status <> 'invited'
					)
				RETURNING i.workspace_id, i.role
			)
			INSERT INTO workspace_memberships (workspace_id, user_id, role, status)
			SELECT workspace_id, $1, role, 'active' FROM consumed
			ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role, status = 'active'
				WHERE workspace_memberships.status = 'invited'
			RETURNING user_id`,
		params,
	});

	// A registration or single sign-on can also leave the account's own membership pending.
	const rows = invited.length
		? invited
		: await db.execute({
				text: `UPDATE workspace_memberships SET status = 'active'
					WHERE workspace_id = COALESCE($2, app_current_workspace_id()) AND user_id = $1
						AND status = 'invited'
					RETURNING user_id`,
				params,
			});

	return rows.length === 1;
}

const MANAGE_WORKSPACE = 'workspace:manage';

/** Explicit application grants, independent of the platform administrator role. */
export type WorkspaceGrants = Readonly<Record<WorkspaceRole, readonly string[]>>;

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
			`Module "${ineffective.module}" grants ${listed} to the platform admin role, but the application uses workspace roles, so no workspace request carries them. Declare them under abilities.workspace.admin (workspace administrators and owners) or abilities.workspace.owner (owners only).`,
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
			'Modules grant workspace abilities, but there are no workspace roles to receive them: those need accounts and workspaces. Select account models and guards, or remove abilities.workspace from the modules.',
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
		abilities: (role: WorkspaceRole) => grants[role],
		async forIssuance(
			database: import('#core/contracts/persistence').SelectedSession,
			workspaceId: number,
			account: import('#core/contracts/authUserDirectory').AuthUserRecord,
		) {
			const [membership] = await database.execute<{ role: WorkspaceRole }>({
				text: "SELECT role FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2 AND status = 'active'",
				params: [workspaceId, account.id],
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
