import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The resolved workspace an execution runs as: its identity, slug and trusted application
 * metadata. Executions carry only a `WorkspaceRef` ({ id }); the runtime resolves this from the
 * application's workspace source. Application extensions belong in `metadata`.
 */
type WorkspaceContext = {
	id: number;
	slug: string;
	/** Trusted application data; never inferred from request headers. */
	metadata?: Readonly<Record<string, unknown>>;
};

const workspaceContext = new AsyncLocalStorage<WorkspaceContext>();

/**
 * A detached, frozen copy of a resolved workspace, or null when it is not a valid workspace.
 *
 * Entry points (HTTP, queue jobs, outbox listeners) install this copy rather than the
 * resolver's object, so a cached or shared resolver result changed later cannot move a
 * running execution to another workspace. Each field is read once, because resolvers may
 * return accessors; `metadata` is structurally cloned.
 */
function snapshotWorkspaceContext(workspace: unknown): WorkspaceContext | null {
	if (!workspace || typeof workspace !== 'object' || Array.isArray(workspace)) {
		return null;
	}

	const id = 'id' in workspace ? workspace.id : undefined;

	const slug = 'slug' in workspace ? workspace.slug : undefined;

	const metadata = 'metadata' in workspace ? workspace.metadata : undefined;

	if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || typeof slug !== 'string') {
		return null;
	}

	if (
		metadata !== undefined &&
		(!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
	) {
		return null;
	}

	return Object.freeze({
		id,
		slug,
		...(metadata === undefined
			? {}
			: {
					// structuredClone copies own enumerable data only, so the entries are the whole record.
					metadata: Object.freeze(Object.fromEntries(Object.entries(structuredClone(metadata)))),
				}),
	});
}

function runWithWorkspace<T>(
	workspace: WorkspaceContext,
	callback: () => T | Promise<T>,
): T | Promise<T> {
	return workspaceContext.run(workspace, callback);
}

function currentWorkspace(): WorkspaceContext | null {
	return workspaceContext.getStore() ?? null;
}

const workspaceHostContext = new AsyncLocalStorage<Readonly<{ id: number; host: string }>>();

/** Keep the host a request's workspace was resolved from, for the links made while it runs. */
function runWithWorkspaceHost<T>(
	id: number,
	host: string,
	callback: () => T | Promise<T>,
): T | Promise<T> {
	return workspaceHostContext.run({ id, host }, callback);
}

/** The request's host, unless the work has moved to another workspace. */
function currentWorkspaceHost(id: number): string | undefined {
	const resolved = workspaceHostContext.getStore();

	return resolved?.id === id ? resolved.host : undefined;
}

function currentWorkspaceId(): number {
	const workspace = currentWorkspace();

	if (!workspace) {
		throw new Error('Workspace context is required.');
	}

	return workspace.id;
}

export type { WorkspaceContext };
export {
	currentWorkspace,
	currentWorkspaceId,
	currentWorkspaceHost,
	runWithWorkspace,
	runWithWorkspaceHost,
	snapshotWorkspaceContext,
	workspaceContext,
};
