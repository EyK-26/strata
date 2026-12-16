/**
 * The job base class and its context types. This module is a canonical standalone subpath
 * (`@getstrata/core/queue/job`), so every public entry shares one `Job` class: job
 * discovery recognises subclasses by identity.
 */
type QueuePriority = 'high' | 'default' | 'low';

/** Logical identity is stable across automatic recovery and supported manual replay. */
interface JobContext {
	/** Verified execution identity supplied by application queue services. */
	readonly actor?: import('../contracts/application').ExecutionActor;
	/**
	 * Tenant of a tenant-signed job, resolved through the application's tenant resolver before
	 * the attempt starts. Use withTenantDatabase for short units of tenant work.
	 */
	readonly tenant?: import('../tenant/tenantContext').TenantContext;
	readonly policy?: import('../contracts/persistence').ScopedPolicy;
	/** Application-wide exporter for system work without a tenant. */
	readonly auditExport?: (signal?: AbortSignal) => Promise<number>;
	readonly cache?: import('../../types/services').CacheLike;
	/** Owned session for jobs without a tenant. */
	readonly database?: import('../database/session').DatabaseSession;
	/** A short transaction bound to this attempt's verified tenant. */
	readonly withTenantDatabase?: <T>(
		work: (tx: import('../database/session').TransactionSession) => T | Promise<T>,
	) => Promise<T>;
	/**
	 * The tenant-scoped transaction of a job with `tenantScope = 'database'`: tenant queries
	 * are filtered to the job's tenant, and the job's writes commit or roll back together.
	 */
	readonly tenantDatabase?: import('../database/session').TransactionSession;
	readonly attempt?: number;
	readonly jobId: string;
	/** Cooperative cancellation for the job attempt. Post-commit callbacks have their own execution context signal. */
	readonly signal: AbortSignal;
	readonly deadlineAtMs?: number;
}

/**
 * How a tenant-signed job reaches the database. Leave unset for short
 * transactions through `context.withTenantDatabase`. Set `'database'` to
 * run the whole attempt inside the tenant's database scope and receive
 * `context.tenantDatabase` instead. That holds one transaction for the attempt, so keep
 * such jobs short and avoid slow external calls inside them.
 */
type JobTenantScope = 'database';

abstract class Job<TPayload extends object = object> {
	static readonly jobName?: string;
	readonly maxAttempts?: number;
	readonly backoffMs?: number;
	readonly priority?: QueuePriority;
	readonly tenantScope?: JobTenantScope;

	abstract handle(payload: TPayload, context?: JobContext): Promise<void>;
}

export type { JobContext, JobTenantScope, QueuePriority };
export { Job };
