/** `services.workspaces`: a signed-in account creates a workspace it owns. */
import { resolveUserId } from '#core/auth/accessControl';
import { currentAuthUser } from '#core/auth/authContext';
import { DB } from '#core/database/model';
import { ForbiddenError, UnauthorizedError, ValidationError } from '#core/errors/http';
import type { PublicTenancyOptions } from '#core/tenant/publicTenantHost';

import { isWorkspaceSlug, WORKSPACES_PER_ACCOUNT } from './workspaceCommands';

export interface CreatedWorkspace {
	readonly id: number;
	readonly slug: string;
	/**
	 * Where the workspace is served, with `tenants.subdomains`; undefined when the application's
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
}

const addressTaken = () =>
	new ValidationError('Validation failed', { slug: ['This address is taken.'] });

/** Subdomain labels that would pass for the application's own hosts. */
const RESERVED_LABELS: ReadonlySet<string> = new Set(['www', 'api', 'app', 'admin', 'mail']);

export function createWorkspaceService({
	rls,
	appUrl,
	tenancy,
	emailVerification,
}: Readonly<{
	rls: boolean;
	appUrl: string;
	tenancy: PublicTenancyOptions | undefined;
	emailVerification: boolean;
}>): WorkspaceService {
	return Object.freeze<WorkspaceService>({
		async create({ slug }) {
			if (!rls) {
				throw new Error('services.workspaces needs tenancy "rls".');
			}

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

			const subdomains = tenancy?.subdomains === true;

			if (!isWorkspaceSlug(slug) || (subdomains && RESERVED_LABELS.has(slug))) {
				throw new ValidationError('Validation failed', {
					slug: [
						'Use 1 to 63 lowercase letters, digits and inner hyphens, and not a reserved name.',
					],
				});
			}

			const url = new URL(appUrl);

			url.hostname = `${slug}.${url.hostname}`;

			// The application may map this host to another workspace, which would keep answering it.
			if (subdomains && (await tenancy.resolveTenantId(url.hostname)) !== null) {
				throw addressTaken();
			}

			// The runtime login cannot write `tenant`: the migration's function does, within the limit.
			const [row] = await DB.transaction((database) =>
				database.execute<{ id: number | null }>({
					text: 'SELECT strata_create_workspace($1, $2) AS id',
					params: [slug, resolveUserId(user)],
				}),
			);

			if (row?.id === 0) {
				throw new ForbiddenError(
					`An account can own ${WORKSPACES_PER_ACCOUNT} workspaces.`,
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
