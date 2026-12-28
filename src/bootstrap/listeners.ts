import { handlerResolve } from '#core/contracts/executionOwnership';
import { resourceService, service, type ServiceDeclaration } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import type {
	AfterCommitModelContext,
	AfterCommitModelListener,
	AfterCommitModelRegistration,
	ForceDeletedRow,
	ModelEffectsDeclaration,
	ModelObserver,
	MutationAction,
	RowMutationAction,
	TypedModelEffect,
} from '#core/database/definitions';
import { MODEL_EVENTS, modelEffects, modelObserverEffects } from '#core/database/definitions';
import type { AnyModelClass, ClassModelKey, ClassModelRow } from '#core/database/modelAuthoring';
import { modelTable } from '#core/database/modelAuthoring';
import type { ModelAttributes } from '#core/database/modelQuery';
import type { EventListener } from '#core/events/index';
import type {
	DurableEvent,
	DurableListener,
	DurableListenerContext,
} from '#core/events/outbox/index';
import {
	currentWorkspace,
	runWithWorkspace,
	workspaceContext,
} from '#core/workspace/workspaceContext';

import type { ModuleServices } from './contracts';
import { LISTENABLE_EVENT_BUS_TOKEN, LISTENER_SERVICES_TOKEN } from './eventBusToken';
import { servicesOver } from './moduleServices';

/** Inert graph declarations, collected before application construction and pool effects. */
export interface ListenerDeclarations {
	readonly services: readonly ServiceDeclaration[];
	readonly modelEffects: readonly ModelEffectsDeclaration[];
}

/** One entry of `listeners`: in-process declarations or a durable (outbox) listener. */
export type Listener = ListenerDeclarations | DurableListener;

/** The row a listener for `action` on model class `C` receives. */
type ModelListenerRow<C extends AnyModelClass, A extends MutationAction> = A extends 'force-deleted'
	? ForceDeletedRow<ClassModelRow<C>, ClassModelKey<C>>
	: ModelAttributes<C['prototype']>;

type ModelListener<R extends object> = (
	row: Readonly<R>,
	context: AfterCommitModelContext,
	services: ModuleServices,
) => ReturnType<AfterCommitModelListener<R>>;

/**
 * Registered with the change rather than called with the commit, to take the workspace of the
 * change: its scope has ended by the time of the commit.
 */
function modelHandler<R extends object>(
	listener: ModelListener<R>,
): AfterCommitModelRegistration<R> {
	return {
		register(row, schedule, context) {
			const workspace = currentWorkspace();

			const notify = () => {
				const committed = context();

				committed.execution.signal.throwIfAborted();

				return listener(row, committed, servicesOver(handlerResolve(committed.execution)));
			};

			return schedule(async () => {
				await (workspace ? runWithWorkspace(workspace, notify) : workspaceContext.exit(notify));
			});
		},
	};
}

/**
 * Declare an after-commit listener; its lifetime belongs to the application graph. A
 * `force-deleted` listener receives only `{ id }`: the record is gone and is not re-read.
 */
export function defineModelListener<C extends AnyModelClass, A extends MutationAction>(
	model: C,
	action: A,
	handler: ModelListener<ModelListenerRow<C, A>>,
): ListenerDeclarations;

export function defineModelListener<R extends object, K extends keyof R & string>(
	model: AnyModelClass,
	...[action, listener]:
		[RowMutationAction, ModelListener<R>] | ['force-deleted', ModelListener<ForceDeletedRow<R, K>>]
): ListenerDeclarations {
	const name = `model.${action}.listener`;

	let declaration: ServiceDeclaration;

	let effect: TypedModelEffect<R, K>;

	// Narrowing on the action ties each branch's handler, and so its token, to its row type.
	if (action === 'force-deleted') {
		const handler = modelHandler(listener);

		const token = createServiceToken<typeof handler>(name);

		declaration = service(token, {
			lifetime: 'application',
			dependencies: [] as const,
			create: () => handler,
		});
		effect = { action, afterCommit: token };
	} else {
		const handler = modelHandler(listener);

		const token = createServiceToken<typeof handler>(name);

		declaration = service(token, {
			lifetime: 'application',
			dependencies: [] as const,
			create: () => handler,
		});
		effect = { action, afterCommit: token };
	}

	return Object.freeze({
		services: Object.freeze([declaration]),
		modelEffects: Object.freeze([
			// The model overload ties the handler's row type to this model; the implementation
			// signature cannot express that link, so it is erased here.
			modelEffects(model, [effect as TypedModelEffect<object, never>]),
		]),
	});
}

/** The lifecycle hooks of one model, each given the record and the application's services. */
type Observer<M> = {
	[Event in keyof ModelObserver<M>]: (model: M, services: ModuleServices) => unknown;
};

/** The methods of an object, those of its class included. */
function methodNames(object: object): string[] {
	const names = new Set<string>();

	for (
		let holder: object | null = object;
		holder && holder !== Object.prototype;
		holder = Object.getPrototypeOf(holder)
	) {
		for (const [name, { value }] of Object.entries(Object.getOwnPropertyDescriptors(holder))) {
			if (name !== 'constructor' && typeof value === 'function') {
				names.add(name);
			}
		}
	}

	return [...names];
}

/**
 * Watch the records of a model. The hooks run during the write, before it commits: `false`
 * from one whose name ends in `-ing` cancels it. Use a listener for work that needs the
 * committed row.
 */
export function defineObserver<C extends AnyModelClass>(
	model: C,
	observer: Observer<C['prototype']>,
): ListenerDeclarations {
	const unknown = methodNames(observer).filter(
		(name) => !MODEL_EVENTS.some((event) => event === name),
	);

	if (unknown.length > 0) {
		throw new TypeError(
			`Unknown observer hook: ${unknown.join(', ')}. The hooks are ${MODEL_EVENTS.join(', ')}.`,
		);
	}

	const token = createServiceToken<ModelObserver<C['prototype']>>(
		`${modelTable(model).name}.observer`,
	);

	return Object.freeze({
		modelEffects: Object.freeze([modelObserverEffects(model, token)]),
		services: Object.freeze([
			service(token, {
				lifetime: 'application',
				dependencies: [LISTENER_SERVICES_TOKEN] as const,
				create: (services) => observing(observer, services),
			}),
		]),
	});
}

function observing<M>(observer: Observer<M>, services: ModuleServices): ModelObserver<M> {
	const bound: ModelObserver<M> = {};

	for (const event of MODEL_EVENTS) {
		const hook = observer[event];

		if (hook) {
			bound[event] = (model: M) => hook.call(observer, model, services);
		}
	}

	return Object.freeze(bound);
}

type ApplicationEventListener = (
	payload: unknown,
	context: Readonly<{ signal: AbortSignal }>,
	services: ModuleServices,
) => ReturnType<EventListener>;

/** Subscribe when the application opens and unsubscribe when it stops. */
export function defineEventListener(
	event: string,
	listener: ApplicationEventListener,
): ListenerDeclarations {
	const token = createServiceToken<() => void>(`${event}.listener`);

	return Object.freeze({
		modelEffects: Object.freeze([]),
		services: Object.freeze([
			resourceService(token, {
				lifetime: 'application',
				dependencies: [LISTENABLE_EVENT_BUS_TOKEN, LISTENER_SERVICES_TOKEN] as const,
				create: (bus, services) => {
					const active = new Set<Promise<void>>();

					return {
						name: event,
						open: (applicationSignal) => ({
							ok: true,
							value: bus.listen(event, async (payload, publisherSignal) => {
								// An earlier dispatch can still hold this listener in its snapshot.
								applicationSignal.throwIfAborted();
								const delivery = Promise.resolve().then(() => {
									const signal = publisherSignal
										? AbortSignal.any([applicationSignal, publisherSignal])
										: applicationSignal;

									signal.throwIfAborted();

									return listener(payload, { signal }, services);
								});

								active.add(delivery);
								try {
									await delivery;
								} finally {
									active.delete(delivery);
								}
							}),
						}),
						stop: (unsubscribe) => unsubscribe(),
						drain: async () => {
							await Promise.allSettled(active);
						},
						close: (unsubscribe) => unsubscribe(),
					};
				},
			}),
		]),
	});
}

interface DurableListenerDefinition {
	readonly name: string;
	readonly event: string;
	readonly handle: (
		event: DurableEvent,
		context: Omit<DurableListenerContext, 'services'>,
		services: ModuleServices,
	) => void | Promise<void>;
}

/** Deliver a durable event from the outbox, retried until the listener succeeds. */
export function defineDurableListener(definition: DurableListenerDefinition): DurableListener {
	const { name, event, handle } = definition;

	return Object.freeze<DurableListener>({
		name,
		event,
		async handle(event, { services, ...context }, execution) {
			context.signal.throwIfAborted();
			await handle(event, context, servicesOver(handlerResolve(execution, services)));
		},
	});
}

export function isDurableListener(value: unknown): value is DurableListener {
	return (
		typeof value === 'object' &&
		value !== null &&
		'name' in value &&
		typeof value.name === 'string' &&
		'event' in value &&
		typeof value.event === 'string' &&
		'handle' in value &&
		typeof value.handle === 'function'
	);
}

export function isListenerDeclarations(value: unknown): value is ListenerDeclarations {
	return (
		typeof value === 'object' &&
		value !== null &&
		'services' in value &&
		Array.isArray(value.services) &&
		'modelEffects' in value &&
		Array.isArray(value.modelEffects)
	);
}

export function isListener(value: unknown): value is Listener {
	return isDurableListener(value) || isListenerDeclarations(value);
}
