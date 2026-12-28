/** The origin a workspace's links lead to, for `services.signedUrl()` and the account mails. */
import {
	normalizeWorkspaceHostname,
	type WorkspaceSelection,
} from '#core/workspace/publicWorkspaceHost';
import type { WorkspaceContext } from '#core/workspace/workspaceContext';

import { isWorkspaceSlug } from './workspaceCommands';

/** `requestHost` is the host of the current request, when it names this workspace. */
type WorkspaceOrigin = (
	workspace: WorkspaceContext,
	requestHost: string | undefined,
) => Promise<URL>;

/**
 * A link leads to a host that serves its workspace: the request's, else the first of the APP_URL
 * host (workspace 1, where its cookies are) and the workspace's subdomain that resolves to it.
 * Without one it is refused.
 */
function createWorkspaceOrigin(appUrl: string, selection?: WorkspaceSelection): WorkspaceOrigin {
	return async ({ id, slug }, requestHost) => {
		const origin = new URL(appUrl);

		if (requestHost !== undefined) {
			origin.hostname = requestHost;

			return origin;
		}

		const domain = origin.hostname;

		const subdomain = selection?.subdomains && isWorkspaceSlug(slug) ? `${slug}.${domain}` : null;

		for (const host of [id === 1 ? domain : null, subdomain]) {
			if (
				host !== null &&
				(!selection ||
					(await selection.resolveWorkspaceId(normalizeWorkspaceHostname(host))) === id)
			) {
				origin.hostname = host;

				return origin;
			}
		}

		if (selection?.subdomains && !subdomain) {
			throw new Error(`Workspace ${id} has a slug that cannot name a subdomain.`);
		}

		throw new Error(
			`No host is known to serve workspace ${id} outside its own requests: ${
				subdomain ? `${subdomain} does not resolve to it.` : 'set workspaces.subdomains.'
			}`,
		);
	};
}

export type { WorkspaceOrigin };
export { createWorkspaceOrigin };
