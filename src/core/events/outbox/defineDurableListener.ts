import { compileHandlerDependencies } from '@getstrata/core/contracts/executionOwnership';
import type { HandlerDependencies, HandlerServices } from '@getstrata/core/contracts/services';

import type { DurableEvent, DurableListener, DurableListenerContext } from './types';

interface DurableListenerDefinition<D extends HandlerDependencies> {
	readonly name: string;
	readonly event: string;
	readonly dependencies: D;
	readonly handle: (
		event: DurableEvent,
		context: Omit<DurableListenerContext, 'services'>,
		services: HandlerServices<D>,
	) => void | Promise<void>;
}

/** Deliver a durable event with dependencies from its own application execution. */
function defineDurableListener<const D extends HandlerDependencies>(
	definition: DurableListenerDefinition<D>,
): DurableListener {
	const { name, event, handle, dependencies } = definition;

	const { resolve } = compileHandlerDependencies(dependencies);

	return Object.freeze<DurableListener>({
		name,
		event,
		async handle(event, { services, ...context }, execution) {
			context.signal.throwIfAborted();
			await handle(event, context, resolve(execution, services));
		},
	});
}

export type { DurableListenerDefinition };
export { defineDurableListener };
