import { createAsyncContextStore } from '../runtime/asyncContextStore';

/**
 * The resolved tenant an execution runs as: its identity, slug and trusted application
 * metadata. Executions carry only a `TenantRef` ({ id }); the runtime resolves this from the
 * application's tenant source. Application extensions belong in `metadata`.
 */
type TenantContext = {
	id: number;
	slug: string;
	/** Trusted application data; never inferred from request headers. */
	metadata?: Readonly<Record<string, unknown>>;
};

const tenantContext = createAsyncContextStore<TenantContext>('@getstrata/tenantContext');

/**
 * A detached, frozen copy of a resolved tenant, or null when it is not a valid tenant.
 *
 * Entry points (HTTP, queue jobs, outbox listeners) install this copy rather than the
 * resolver's object, so a cached or shared resolver result changed later cannot move a
 * running execution to another tenant. Each field is read once, because resolvers may
 * return accessors; `metadata` is structurally cloned.
 */
function snapshotTenantContext(tenant: unknown): TenantContext | null {
	if (!tenant || typeof tenant !== 'object' || Array.isArray(tenant)) {
		return null;
	}

	const id = 'id' in tenant ? tenant.id : undefined;

	const slug = 'slug' in tenant ? tenant.slug : undefined;

	const metadata = 'metadata' in tenant ? tenant.metadata : undefined;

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

function runWithTenant<T>(tenant: TenantContext, callback: () => T | Promise<T>): T | Promise<T> {
	return tenantContext.run(tenant, callback);
}

function currentTenant(): TenantContext | null {
	return tenantContext.getStore() ?? null;
}

const workspaceHostContext = createAsyncContextStore<Readonly<{ id: number; host: string }>>(
	'@getstrata/workspaceHost',
);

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

function currentTenantId(): number {
	const tenant = currentTenant();

	if (!tenant) {
		throw new Error('Tenant context is required.');
	}

	return tenant.id;
}

export type { TenantContext };
export {
	currentTenant,
	currentTenantId,
	currentWorkspaceHost,
	runWithTenant,
	runWithWorkspaceHost,
	snapshotTenantContext,
	tenantContext,
};
