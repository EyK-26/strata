import { handlerResolve } from '@getstrata/core/contracts/executionOwnership';
import {
	resourceService,
	service,
	type ServiceDeclaration,
} from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import type {
	AfterCommitModelContext,
	AfterCommitModelListener,
	AfterCommitModelRegistration,
	ForceDeletedRow,
	ModelDefinition,
	ModelEffectsDeclaration,
	MutationAction,
	MutationRow,
	RowMutationAction,
	TypedModelEffect,
} from '@getstrata/core/database/definitions';
import { modelEffects } from '@getstrata/core/database/definitions';
import type {
	AnyModelClass,
	ClassModelKey,
	ClassModelRow,
	Model,
	ModelAttributes,
} from '@getstrata/core/database/model';
import type { EventListener } from '@getstrata/core/events';
import type {
	DurableEvent,
	DurableListener,
	DurableListenerContext,
} from '@getstrata/core/events/outbox';
import { currentTenant, runWithTenant, tenantContext } from '@getstrata/core/tenant/tenantContext';

import type { ModuleServices } from './contracts';
import { LISTENABLE_EVENT_BUS_TOKEN, LISTENER_SERVICES_TOKEN } from './eventBusToken';
import { servicesOver } from './moduleServices';

/** Inert graph declarations, collected before application construction and pool effects. */
export interface ListenerDeclarations {
	readonly services: readonly ServiceDeclaration[];
	readonly modelEffects: readonly ModelEffectsDeclaration[];
}

function isListenerModel(value: unknown): value is AnyModelClass {
	return typeof value === 'function';
}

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
			const tenant = currentTenant();

			const notify = () => {
				const committed = context();

				committed.execution.signal.throwIfAborted();

				return listener(row, committed, servicesOver(handlerResolve(committed.execution)));
			};

			return schedule(async () => {
				await (tenant ? runWithTenant(tenant, notify) : tenantContext.exit(notify));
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

export function defineModelListener<
	R extends object,
	K extends keyof R & string,
	T extends Model<R, K>,
	A extends MutationAction,
>(
	model: ModelDefinition<R, K, T>,
	action: A,
	handler: ModelListener<MutationRow<R, K, A>>,
): ListenerDeclarations;

export function defineModelListener<
	R extends object,
	K extends keyof R & string,
	T extends Model<R, K>,
>(
	model: AnyModelClass | ModelDefinition<R, K, T>,
	...[action, listener]:
		[RowMutationAction, ModelListener<R>] | ['force-deleted', ModelListener<ForceDeletedRow<R, K>>]
): ListenerDeclarations {
	const name = `${isListenerModel(model) ? 'model' : model.name}.${action}.listener`;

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
			isListenerModel(model)
				? // The model overload ties the handler's row type to this model; the implementation
					// signature cannot express that link, so it is erased here.
					modelEffects(model, [effect as TypedModelEffect<object, never>])
				: modelEffects(model, [effect]),
		]),
	});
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

export type { DurableListenerDefinition };
