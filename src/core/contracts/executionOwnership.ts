import { createServiceToken } from '@getstrata/core/contracts/token';

import type { ResourceSpec } from './application';
import type { NonPromisePayload } from './services';

/** Internal synchronous context installation around the complete leased invocation. */
type OwnedInvocation = <R>(invoke: () => R) => R;

/** Internal immutable observation; errors remain opaque caller-owned payloads. */
interface Joined<T> {
	readonly invoked: boolean;
	readonly body: Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: unknown }>;
	readonly strictFailed: boolean;
	readonly retained: boolean;
	/** Inspection only: these occurrences are already joined by the parent tree. */
	readonly strict: readonly Readonly<{ error: unknown }>[];
}

/** Internal authority for one actual node; never supplied to public operation work. */
interface OwnedBoundary {
	readonly acquire: <T>(spec: ResourceSpec<T> & NonPromisePayload<T>) => Promise<T>;
	/** Complete trusted framework bookkeeping from this exact live direct body. */
	readonly finalize: (work: () => undefined) => Promise<Joined<void>>;
	/** Validate the current live body is this boundary or one of its actual descendants. */
	readonly assertWithin: () => void;
	/** Restore this exact live direct body for a native continuation, without reviving it. */
	readonly bindNative: <A extends readonly unknown[], R>(
		work: (...args: A) => Promise<R>,
	) => (...args: A) => Promise<R>;
}

/** Internal execution-bound dispatch through the existing task launcher and journal. */
interface OwnedExecution {
	/** Run verified post-commit observers under one bounded, execution-local lifetime. */
	readonly afterCommit: (work: () => Promise<void>) => Promise<void>;
	/**
	 * What cancels a statement sent under the execution signal `signal`: nothing for the signal of
	 * post-commit observers, whose statements are left to finish.
	 */
	readonly statementCancellation: (signal: AbortSignal) => AbortSignal | undefined;
	readonly joined: <T>(
		work: (task: OwnedBoundary) => T | Promise<T>,
		enter?: OwnedInvocation,
	) => Promise<Joined<T>>;
}

const CORE_EXECUTION_OWNERSHIP_TOKEN = createServiceToken<OwnedExecution>(
	'core.execution.ownership',
);

export type { Joined, OwnedBoundary, OwnedExecution, OwnedInvocation };
export { CORE_EXECUTION_OWNERSHIP_TOKEN };

// Bootstrap is a separate package. Its adapters share Core's read-only binding plan.
// Only Core may attach execution resolvers or mark framework capabilities.
export { compileHandlerDependencies } from './handlerScope';
