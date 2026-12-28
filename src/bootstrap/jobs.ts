import type { ExecutionContext } from '#core/contracts/application';
import { handlerResolve } from '#core/contracts/executionOwnership';
import {
	Job,
	type JobAttemptContext,
	type JobContext,
	type JobMiddleware,
	type JobWorkspaceScope,
	type QueuePriority,
} from '#core/queue/job';
import { readJobLimits } from '#core/queue/jobLimits';

import type { ModuleServices } from './contracts';
import { servicesOver } from './moduleServices';

interface JobDefinition<P extends object> {
	readonly name: string;
	readonly maxAttempts?: number;
	readonly backoffMs?: number;
	/** How long one attempt may take; without it there is no limit. */
	readonly timeoutMs?: number;
	readonly priority?: QueuePriority;
	readonly workspaceScope?: JobWorkspaceScope;
	readonly middleware?: readonly JobMiddleware[];
	readonly handle: (
		payload: P,
		context: JobAttemptContext,
		services: ModuleServices,
	) => void | Promise<void>;
}

type DefinedJob<P extends object> = (new () => Job<P>) & { readonly jobName: string };

/** Construct a dispatchable job class whose handler receives the application's services. */
function defineJob<P extends object>(definition: JobDefinition<P>): DefinedJob<P> {
	const { name, handle, priority, workspaceScope } = definition;

	if (typeof name !== 'string' || !name.trim() || typeof handle !== 'function') {
		throw new TypeError('Job definitions require a nonempty name and a handler.');
	}

	const { maxAttempts, backoffMs, timeoutMs } = readJobLimits(definition);

	const middleware = definition.middleware && Object.freeze([...definition.middleware]);

	return class extends Job<P> {
		static override readonly jobName = name;
		override readonly maxAttempts = maxAttempts;
		override readonly backoffMs = backoffMs;
		override readonly timeoutMs = timeoutMs;
		override readonly priority = priority;
		override readonly workspaceScope = workspaceScope;
		override readonly middleware = middleware;

		override async handle(payload: P, context?: JobContext, execution?: ExecutionContext) {
			if (!context) {
				throw new Error(`Job "${name}" requires a queue attempt context.`);
			}

			const { services, ...attempt } = context;

			attempt.signal.throwIfAborted();
			await handle(payload, attempt, servicesOver(handlerResolve(execution, services)));
		}
	};
}

export { defineJob };
