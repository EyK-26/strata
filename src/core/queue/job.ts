import type { JobMiddleware } from './jobMiddleware';

export { type JobMiddleware, rateLimited, withoutOverlapping } from './jobMiddleware';
import type { ExecutionContext } from '../contracts/application';

/**
 * The job base class and its context types. This module is a canonical standalone subpath
 * (`./job`), so every public entry shares one `Job` class: job
 * discovery recognises subclasses by identity.
 */
type QueuePriority = 'high' | 'default' | 'low';

/**
 * What the queue establishes for one attempt: identity, workspace, database access and
 * cancellation. Logical identity is stable across automatic recovery and supported manual
 * replay.
 */
interface JobAttemptContext {
	/** Verified execution identity supplied by application queue services. */
	readonly actor?: import('../contracts/application').ExecutionActor;
	/**
	 * The workspace the job was signed for, as the application's resolver returns it before
	 * the attempt starts. Use withWorkspaceDatabase for short units of workspace work.
	 */
	readonly workspace?: import('../workspace/workspaceContext').WorkspaceContext;
	readonly policy?: import('../contracts/persistence').ScopedPolicy;
	readonly cache?: import('../contracts/cache').CacheLike;
	/** Owned session for jobs without a workspace. */
	readonly database?: import('../database/session').DatabaseSession;
	/** A short transaction bound to this attempt's verified workspace. */
	readonly withWorkspaceDatabase?: <T>(
		work: (tx: import('../database/session').TransactionSession) => T | Promise<T>,
	) => Promise<T>;
	/**
	 * The workspace-scoped transaction of a job with `workspaceScope = 'database'`: workspace queries
	 * are filtered to the job's workspace, and the job's writes commit or roll back together.
	 */
	readonly workspaceDatabase?: import('../database/session').TransactionSession;
	readonly attempt?: number;
	readonly jobId: string;
	/** Cooperative cancellation for the job attempt. Post-commit callbacks have their own execution context signal. */
	readonly signal: AbortSignal;
}

/** What a job's `handle` receives: its attempt and the application's services. */
interface JobContext extends JobAttemptContext {
	/**
	 * The application container, read-only: the services HTTP route factories resolve. Resolve
	 * them inside `handle`, which runs in the attempt's workspace context, so workspace-aware services
	 * (the workspace-scoped cache) act for this job's workspace. The container holds no database
	 * session: database work stays on `database`, `withWorkspaceDatabase` or `workspaceDatabase`.
	 */
	readonly services: import('../contracts/token').ServiceResolver;
}

/**
 * How a job class or manifest factory is constructed for each attempt: with the same
 * read-only services as `JobContext.services`, inside the attempt's workspace context.
 */
type JobFactory = (services: import('../contracts/token').ServiceResolver) => Job;

/**
 * How a workspace-signed job reaches the database. Leave unset for short
 * transactions through `context.withWorkspaceDatabase`. Set `'database'` to
 * run the whole attempt inside the workspace's database scope and receive
 * `context.workspaceDatabase` instead. That holds one transaction for the attempt, so keep
 * such jobs short and avoid slow external calls inside them.
 */
type JobWorkspaceScope = 'database';

abstract class Job<TPayload extends object = object> {
	static readonly jobName?: string;
	readonly maxAttempts?: number;
	readonly backoffMs?: number;
	/**
	 * How long one attempt may take. After it `context.signal` aborts and the attempt has failed,
	 * even if `handle` returns later.
	 */
	readonly timeoutMs?: number;
	readonly priority?: QueuePriority;
	readonly workspaceScope?: JobWorkspaceScope;
	readonly middleware?: readonly JobMiddleware[];

	abstract handle(
		payload: TPayload,
		context?: JobContext,
		execution?: ExecutionContext,
	): Promise<void>;
}

export type { JobAttemptContext, JobContext, JobFactory, JobWorkspaceScope, QueuePriority };
export { Job };
