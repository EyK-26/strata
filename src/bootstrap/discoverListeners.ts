import { join } from 'node:path';

import { APPLICATION_EVENT_BUS_TOKEN } from '@getstrata/bootstrap/events';
import { compileHandlerDependencies } from '@getstrata/core/contracts/executionOwnership';
import {
	type HandlerDependencies,
	type HandlerServices,
	resourceService,
	service,
	type ServiceDeclaration,
} from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import type { BaseRepository } from '@getstrata/core/database/baseRepository';
import type {
	AfterCommitRepositoryContext,
	AfterCommitRepositoryListener,
	ForceDeletedRow,
	RepositoryAction,
	RepositoryDefinition,
	RepositoryEffectsDeclaration,
	RepositoryRow,
	RowRepositoryAction,
	TypedRepositoryEffect,
} from '@getstrata/core/database/definitions';
import { modelEffects, repositoryEffects } from '@getstrata/core/database/definitions';
import type {
	AnyModelClass,
	ClassModelKey,
	ClassModelRow,
	ModelAttributes,
} from '@getstrata/core/database/model';
import type { EventListener } from '@getstrata/core/events';

import {
	importInfrastructure,
	type InfrastructureDiscoveryOptions,
	infrastructureFiles,
	infrastructureManifest,
} from './infrastructureDiscovery';

/** Inert graph declarations, collected before application construction and pool effects. */
export interface ListenerDeclarations {
	readonly services: readonly ServiceDeclaration[];
	readonly repositoryEffects: readonly RepositoryEffectsDeclaration[];
}

export type DiscoverListenersOptions = InfrastructureDiscoveryOptions<ListenerDeclarations>;

function snapshot(value: unknown, location: string): ListenerDeclarations {
	if (!value || typeof value !== 'object') {
		throw new TypeError(`Invalid listener declarations at ${location}.`);
	}

	const fields = Object.getOwnPropertyDescriptors(value);

	const services = fields.services?.value,
		effects = fields.repositoryEffects?.value;

	if (
		!fields.services ||
		!('value' in fields.services) ||
		!Array.isArray(services) ||
		!fields.repositoryEffects ||
		!('value' in fields.repositoryEffects) ||
		!Array.isArray(effects)
	) {
		throw new TypeError(
			`Listener ${location} must export services and repositoryEffects declarations; registrar callbacks are no longer supported.`,
		);
	}

	return Object.freeze({
		services: Object.freeze([...services]),
		repositoryEffects: Object.freeze([...effects]),
	});
}

export async function discoverListeners(
	options: DiscoverListenersOptions = {},
	additional: readonly ListenerDeclarations[] = [],
): Promise<readonly ListenerDeclarations[]> {
	const result: ListenerDeclarations[] = [];

	const manifest = infrastructureManifest(options);

	const seen = new Set<object>();

	const add = (input: unknown, location: string) => {
		const value =
			input && typeof input === 'object' && Object.getOwnPropertyDescriptor(input, 'default')?.value
				? Object.getOwnPropertyDescriptor(input, 'default')?.value
				: input;

		if (value && typeof value === 'object') {
			if (seen.has(value)) {
				return;
			}

			seen.add(value);
		}

		result.push(snapshot(value, location));
	};

	if (manifest !== undefined) {
		for (const [index, value] of manifest.entries()) {
			add(value, `manifest[${index}]`);
		}
	} else {
		for (const file of await infrastructureFiles(
			options.directory ?? join(process.cwd(), 'src', 'listeners'),
			options.exclude,
		)) {
			const exports = await importInfrastructure(file);

			add(exports.default, file);
		}
	}

	for (const [index, declarations] of additional.entries()) {
		add(declarations, `module listener declarations[${index}]`);
	}

	return Object.freeze(result);
}

function isListenerModel(value: unknown): value is AnyModelClass {
	return typeof value === 'function';
}

/** The row a listener for `action` on model class `C` receives. */
type ModelListenerRow<
	C extends AnyModelClass,
	A extends RepositoryAction,
> = A extends 'force-deleted'
	? ForceDeletedRow<ClassModelRow<C>, ClassModelKey<C>>
	: ModelAttributes<C['prototype']>;

interface ListenerHandler<P, C, D extends HandlerDependencies> {
	readonly dependencies: D;
	readonly handle: (payload: P, context: C, services: HandlerServices<D>) => void | Promise<void>;
}

type ModelListener<R extends object, D extends HandlerDependencies> =
	AfterCommitRepositoryListener<R> | ListenerHandler<Readonly<R>, AfterCommitRepositoryContext, D>;

function modelHandler<R extends object, const D extends HandlerDependencies>(
	listener: ModelListener<R, D>,
): AfterCommitRepositoryListener<R> {
	if (typeof listener === 'function') {
		return listener;
	}

	const { handle, dependencies } = listener;

	const { resolve } = compileHandlerDependencies(dependencies);

	return (row, context) => {
		context.execution.signal.throwIfAborted();

		return handle(row, context, resolve(context.execution));
	};
}

/**
 * Declare an after-commit listener; its lifetime belongs to the application graph. A
 * `force-deleted` listener receives only `{ id }`: the record is gone and is not re-read.
 */
export function defineModelListener<
	C extends AnyModelClass,
	A extends RepositoryAction,
	const D extends HandlerDependencies,
>(model: C, action: A, handler: ModelListener<ModelListenerRow<C, A>, D>): ListenerDeclarations;

export function defineModelListener<
	R extends object,
	K extends keyof R & string,
	T extends BaseRepository<R, K>,
	A extends RepositoryAction,
	const D extends HandlerDependencies,
>(
	repository: RepositoryDefinition<R, K, T>,
	action: A,
	handler: ModelListener<RepositoryRow<R, K, A>, D>,
): ListenerDeclarations;

export function defineModelListener<
	R extends object,
	K extends keyof R & string,
	T extends BaseRepository<R, K>,
	const D extends HandlerDependencies,
>(
	repository: AnyModelClass | RepositoryDefinition<R, K, T>,
	...[action, listener]:
		| [RowRepositoryAction, ModelListener<R, D>]
		| ['force-deleted', ModelListener<ForceDeletedRow<R, K>, D>]
): ListenerDeclarations {
	const name = `${isListenerModel(repository) ? 'model' : repository.name}.${action}.listener`;

	let declaration: ServiceDeclaration;

	let effect: TypedRepositoryEffect<R, K>;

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
		repositoryEffects: Object.freeze([
			isListenerModel(repository)
				? // The model overload ties the handler's row type to this model; the implementation
					// signature cannot express that link, so it is erased here.
					modelEffects(repository, [effect as TypedRepositoryEffect<object, never>])
				: repositoryEffects(repository, [effect]),
		]),
	});
}

type EventListenerContext = Readonly<{ signal: AbortSignal }>;

type ApplicationEventListener = (
	payload: unknown,
	signal: AbortSignal,
) => ReturnType<EventListener>;

function prepareEventListener<const D extends HandlerDependencies>(
	listener: ApplicationEventListener | ListenerHandler<unknown, EventListenerContext, D>,
) {
	if (typeof listener === 'function') {
		return { tokens: [], prepare: () => listener };
	}

	const { handle, dependencies } = listener;

	const { tokens, fromValues } = compileHandlerDependencies(dependencies);

	return {
		tokens,
		prepare: (values: readonly unknown[]) => {
			const services = fromValues(values);

			return (payload: unknown, signal: AbortSignal) => handle(payload, { signal }, services);
		},
	};
}

/** Subscribe when the application opens and unsubscribe when it stops. */
export function defineEventListener<const D extends HandlerDependencies>(
	event: string,
	listener: ApplicationEventListener | ListenerHandler<unknown, EventListenerContext, D>,
): ListenerDeclarations {
	const token = createServiceToken<() => void>(`${event}.listener`);

	const { tokens, prepare } = prepareEventListener(listener);

	return Object.freeze({
		repositoryEffects: Object.freeze([]),
		services: Object.freeze([
			resourceService(token, {
				lifetime: 'application',
				dependencies: [APPLICATION_EVENT_BUS_TOKEN, ...tokens] as const,
				create: (bus, ...values) => {
					const handle = prepare(values);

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

									return handle(payload, signal);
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
