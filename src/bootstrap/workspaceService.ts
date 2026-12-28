/** `services.workspaces`: the members of the current workspace, and new workspaces. */
import { currentAuthUser } from '#core/auth/authContext';
import { DB } from '#core/database/model';
import { ForbiddenError, UnauthorizedError, ValidationError } from '#core/errors/http';
import { frameworkText } from '#core/language/language';
import { selectedModelSession } from '#core/runtime/modelScope';
import type { WorkspaceSelection } from '#core/workspace/publicWorkspaceHost';
import { currentWorkspace } from '#core/workspace/workspaceContext';

import {
	findWorkspaceMember,
	listWorkspaceMembers,
	type StoredAccountColumns,
	type WorkspaceMember,
	type WorkspaceMemberPage,
} from './membershipService';
import { isWorkspaceSlug, WORKSPACES_PER_ACCOUNT } from './workspaceCommands';

export interface CreatedWorkspace {
	readonly id: number;
	readonly slug: string;
	/**
	 * Where the workspace is served, with `workspaces.subdomains`; undefined when the application's
	 * resolver decides. Cookies belong to one host, so the owner signs in there again.
	 */
	readonly url: string | undefined;
}

export interface WorkspaceService {
	/**
	 * Creates a workspace owned by the signed-in account, in one transaction. A slug that is
	 * unusable or taken, or whose host another workspace answers on, is refused with 422 at
	 * `slug`, and an account at its limit of owned workspaces with 403 `workspace_limit`. With
	 * email verification, the address must be verified.
	 */
	create(input: Readonly<{ slug: string }>): Promise<CreatedWorkspace>;
	/**
	 * One page of the members of the current workspace, ordered by id and 100 unless `limit` says
	 * otherwise: in a request, job, listener, schedule or command that runs in a workspace, and
	 * throwing outside one. The next page starts `after` the last id of this one. It does not
	 * check who asks.
	 */
	members(page?: WorkspaceMemberPage): Promise<WorkspaceMember[]>;
	/** The member with this account id, or null. It runs where `members()` does. */
	member(id: number): Promise<WorkspaceMember | null>;
}

const addressTaken = () =>
	new ValidationError('The given data was invalid.', { slug: ['This address is taken.'] });

/** Subdomain labels that would pass for the application's own hosts. */
const RESERVED_LABELS: ReadonlySet<string> = new Set(['www', 'api', 'app', 'admin', 'mail']);

export function createWorkspaceService({
	workspaces,
	appUrl,
	selection,
	emailVerification,
	storedColumns,
}: Readonly<{
	/** Reads encrypted account columns; undefined in an application without accounts. */
	storedColumns: (() => StoredAccountColumns) | undefined;
	workspaces: boolean;
	appUrl: string;
	selection: WorkspaceSelection | undefined;
	emailVerification: boolean;
}>): WorkspaceService {
	const assertWorkspaces = () => {
		if (!workspaces) {
			throw new Error('services.workspaces needs an application with workspaces.');
		}
	};

	/** Where the members are read, and how their stored columns are. */
	const members = () => {
		assertWorkspaces();

		if (!storedColumns) {
			throw new Error('services.workspaces needs accounts to list members: declare `auth`.');
		}

		// Not in a transaction of its own: that would refuse every query running beside this one.
		const session = selectedModelSession();

		if (!session || !currentWorkspace()) {
			throw new Error(
				'services.workspaces needs a workspace to run in to list members: a request, withWorkspace, or a job with workspaceScope: "database".',
			);
		}

		return [session, storedColumns()] as const;
	};

	return Object.freeze<WorkspaceService>({
		async members(page) {
			return listWorkspaceMembers(...members(), page);
		},

		async member(id) {
			return findWorkspaceMember(...members(), id);
		},

		async create({ slug }) {
			assertWorkspaces();

			const user = currentAuthUser();

			if (!user) {
				throw new UnauthorizedError('Sign in to create a workspace.');
			}

			if (emailVerification && !user.emailVerifiedAt) {
				throw new ForbiddenError(
					'Verify your email before creating a workspace.',
					undefined,
					'email_unverified',
				);
			}

			const subdomains = selection?.subdomains === true;

			if (!isWorkspaceSlug(slug) || (subdomains && RESERVED_LABELS.has(slug))) {
				throw new ValidationError('The given data was invalid.', {
					slug: [
						'Use 1 to 63 lowercase letters, digits and inner hyphens, and not a reserved name.',
					],
				});
			}

			const url = new URL(appUrl);

			url.hostname = `${slug}.${url.hostname}`;

			// The application may map this host to another workspace, which would keep answering it.
			if (subdomains && (await selection.resolveWorkspaceId(url.hostname)) !== null) {
				throw addressTaken();
			}

			// The runtime login cannot write `workspaces`: the migration's function does, within the limit.
			const [row] = await DB.transaction((database) =>
				database.execute<{ id: number | null }>({
					text: 'SELECT strata_create_workspace($1, $2) AS id',
					params: [slug, user.id],
				}),
			);

			if (row?.id === 0) {
				throw new ForbiddenError(
					frameworkText('An account can own :count workspaces.', {
						count: WORKSPACES_PER_ACCOUNT,
					}),
					undefined,
					'workspace_limit',
				);
			}

			if (!row?.id) {
				throw addressTaken();
			}

			return Object.freeze({ id: row.id, slug, url: subdomains ? url.origin : undefined });
		},
	});
}
