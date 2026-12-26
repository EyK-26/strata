import type { ExecutionContext } from './application';
import { createServiceToken } from './token';

/** Canonical implicit execution dependency; applications cannot declare or override it. */
const CORE_EXECUTION_CONTEXT_TOKEN = createServiceToken<ExecutionContext>('core.execution.context');

export type {
	ExecutionActor,
	ExecutionContext,
	ExecutionEnvelope,
	ExecutionTaskOutcome,
} from './application';
export { CORE_EXECUTION_CONTEXT_TOKEN };
