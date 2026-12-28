import {
	createWorkspaceSelector,
	type WorkspaceSelection,
} from '#core/workspace/publicWorkspaceHost';
import { resolveHostWorkspace, type WorkspaceResolver } from '#core/workspace/requestWorkspace';
import { runWithWorkspace } from '#core/workspace/workspaceContext';

export interface HostWorkspaceOptions {
	readonly production: boolean;
	readonly allowDevHeaders: boolean;
	readonly resolveWorkspace: WorkspaceResolver;
	readonly workspaceSelection?: WorkspaceSelection;
}

/** Runs a handler inside the workspace the request's host selects, as the HTTP kernel does. */
export function hostWorkspaceMiddleware(options: HostWorkspaceOptions) {
	const select = options.workspaceSelection
		? createWorkspaceSelector(options.workspaceSelection)
		: undefined;

	return async (request: Request, next: () => Promise<Response>) => {
		const workspace = await resolveHostWorkspace(
			request,
			options,
			options.resolveWorkspace,
			select,
		);

		return await runWithWorkspace(workspace, next);
	};
}
