import type { ExecutionContext } from '@getstrata/core/contracts/application';
import { handlerResolve } from '@getstrata/core/contracts/executionOwnership';
import {
	Job,
	type JobAttemptContext,
	type JobContext,
	type JobMiddleware,
	type JobTenantScope,
	type QueuePriority,
} from '@getstrata/core/queue/job';

import type { ModuleServices } from './contracts';
import { servicesOver } from './moduleServices';

interface JobDefinition<P extends object> {
	readonly name: string;
	readonly maxAttempts?: number;
	readonly backoffMs?: number;
	readonly priority?: QueuePriority;
	readonly tenantScope?: JobTenantScope;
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
	const { name, handle, maxAttempts, backoffMs, priority, tenantScope } = definition;

	if (typeof name !== 'string' || !name.trim() || typeof handle !== 'function') {
		throw new TypeError('Job definitions require a nonempty name and a handler.');
	}

	const middleware = definition.middleware && Object.freeze([...definition.middleware]);

	return class extends Job<P> {
		static override readonly jobName = name;
		override readonly maxAttempts = maxAttempts;
		override readonly backoffMs = backoffMs;
		override readonly priority = priority;
		override readonly tenantScope = tenantScope;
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

export type { DefinedJob, JobDefinition };
export { defineJob };
