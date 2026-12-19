import { join } from 'node:path';

import { APPLICATION_EVENT_BUS_TOKEN } from '@getstrata/bootstrap/events';
import type { ServiceDeclaration } from '@getstrata/core/contracts/services';
import { resourceService, service } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import type { BaseRepository } from '@getstrata/core/database/baseRepository';
import type {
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

/**
 * Declare an after-commit listener; its lifetime belongs to the application graph. A
 * `force-deleted` listener receives only `{ id }`: the record is gone and is not re-read.
 */
export function defineModelListener<C extends AnyModelClass, A extends RepositoryAction>(
	model: C,
	action: A,
	handler: AfterCommitRepositoryListener<ModelListenerRow<C, A>>,
): ListenerDeclarations;

export function defineModelListener<
	R extends object,
	K extends keyof R & string,
	T extends BaseRepository<R, K>,
	A extends RepositoryAction,
>(
	repository: RepositoryDefinition<R, K, T>,
	action: A,
	handler: AfterCommitRepositoryListener<RepositoryRow<R, K, A>>,
): ListenerDeclarations;

export function defineModelListener<
	R extends object,
	K extends keyof R & string,
	T extends BaseRepository<R, K>,
>(
	repository: AnyModelClass | RepositoryDefinition<R, K, T>,
	...[action, handler]:
		| [RowRepositoryAction, AfterCommitRepositoryListener<R>]
		| ['force-deleted', AfterCommitRepositoryListener<ForceDeletedRow<R, K>>]
): ListenerDeclarations {
	const name = `${isListenerModel(repository) ? 'model' : repository.name}.${action}.listener`;

	let declaration: ServiceDeclaration;

	let effect: TypedRepositoryEffect<R, K>;

	// Narrowing on the action ties each branch's handler, and so its token, to its row type.
	if (action === 'force-deleted') {
		const token = createServiceToken<typeof handler>(name);

		declaration = service(token, {
			lifetime: 'application',
			dependencies: [] as const,
			create: () => handler,
		});
		effect = { action, afterCommit: token };
	} else {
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

/** Subscribe when the application opens and unsubscribe when it stops. */
export function defineEventListener(
	event: string,
	handler: Parameters<import('@getstrata/core/events').EventBus['listen']>[1],
): ListenerDeclarations {
	const token = createServiceToken<() => void>(`${event}.listener`);

	return Object.freeze({
		repositoryEffects: Object.freeze([]),
		services: Object.freeze([
			resourceService(token, {
				lifetime: 'application',
				dependencies: [APPLICATION_EVENT_BUS_TOKEN] as const,
				create: (bus) => ({
					name: event,
					open: () => ({ ok: true, value: bus.listen(event, handler) }),
					close: (unsubscribe) => unsubscribe(),
				}),
			}),
		]),
	});
}
