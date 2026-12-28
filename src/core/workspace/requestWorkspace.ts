import { BadRequestError, ForbiddenError } from '../errors/http';

import type { WorkspaceContext } from './workspaceContext';

const DEFAULT_WORKSPACE: WorkspaceContext = {
	id: 1,
	slug: 'default',
};

/** Resolves a workspace id from the application's workspace source; `null` when it does not exist. */
type WorkspaceResolver = (id: number) => Promise<WorkspaceContext | null>;

/** Canonical workspace IDs only: `2abc`, `0`, `-1`, `1e1` and `02` are refused, never read as
 * another workspace or ignored in favour of the default workspace. */
function workspaceHeader(request: Request) {
	const value = request.headers.get('x-workspace-id')?.trim();

	const present = value !== undefined && value.length > 0;

	const id = present && /^[1-9]\d*$/.test(value) ? Number(value) : Number.NaN;

	const assertCanonical = () => {
		if (present && !Number.isSafeInteger(id)) {
			throw new BadRequestError(
				'Invalid x-workspace-id header. Expected a positive integer workspace ID.',
			);
		}
	};

	return { present, id, assertCanonical };
}

type DevelopmentHeaders = Readonly<{ production: boolean; allowDevHeaders: boolean }>;

/** Whether the request names its workspace with the development header, ahead of its host. */
function namesDevelopmentWorkspace(request: Request, config: DevelopmentHeaders): boolean {
	return !config.production && config.allowDevHeaders && workspaceHeader(request).present;
}

/**
 * The workspace of a request, whoever sends it: outside production the development header's, or
 * the approved host's, or the default one.
 */
async function resolveHostWorkspace(
	request: Request,
	config: { readonly production: boolean; readonly allowDevHeaders: boolean },
	resolver: WorkspaceResolver,
	selectPublicWorkspace?: (request: Request) => Promise<number>,
): Promise<WorkspaceContext> {
	const header = workspaceHeader(request);

	const devHeaders = !config.production && config.allowDevHeaders;

	if (devHeaders) {
		header.assertCanonical();
	}

	const workspaceId =
		devHeaders && header.present
			? header.id
			: selectPublicWorkspace
				? await selectPublicWorkspace(request)
				: DEFAULT_WORKSPACE.id;

	if (config.production && !selectPublicWorkspace) {
		throw new ForbiddenError('Public workspace host resolver is required.');
	}

	const guestWorkspace = await resolver(workspaceId);

	if (selectPublicWorkspace && !guestWorkspace) {
		throw new ForbiddenError('Workspace not found.');
	}

	if (guestWorkspace) {
		return guestWorkspace;
	}

	if (!config.production && !header.present && workspaceId === DEFAULT_WORKSPACE.id) {
		throw new ForbiddenError(
			'Default workspace is unavailable. Run bun strata migrate locally or bun strata migrate --test for the test database.',
		);
	}

	throw new ForbiddenError('Workspace not found.');
}

export type { WorkspaceResolver };
export { DEFAULT_WORKSPACE, namesDevelopmentWorkspace, resolveHostWorkspace, workspaceHeader };
