import type {
	ModelAttributeOptions,
	ModelBinding,
	ModelDefinition,
	ModelObserver,
	ModelState,
	RepositoryDefinition,
} from '@getstrata/core/database/definitions';
import {
	defineModel as defineModelDefinition,
	defineRepository,
} from '@getstrata/core/database/definitions';

import { builtinModelConstructor } from '#strata-orm-internal';

import type { AnyServiceToken, ServiceToken } from '../contracts/token';

import BaseRepository from './baseRepository.ts';
import { Model } from './model.ts';
import type {
	AuthoredModelClass,
	InferModelFields,
	ModelClassOptions,
	ModelFields,
} from './modelAuthoring';
import { defineAuthoredModel } from './modelAuthoring';
import type { RepositoryQuery } from './repositoryQuery.ts';
import type { TableDefinition } from './table';

type AuthoringOptions = ModelClassOptions<ModelFields, string>;

type DefinitionOptions<
	R extends object,
	K extends keyof R & string,
	M extends Model<R, K>,
	T extends BaseRepository<R, K>,
	D extends readonly AnyServiceToken[],
> = Parameters<typeof defineModelDefinition<R, K, M, T, D>>[0];

/**
 * Discriminates the two `defineModel` option shapes by their one distinguishing key, as `in`
 * narrowing would, but from own properties only and without invoking a `fields` getter.
 */
function hasOwnFields<O extends object>(
	options: AuthoringOptions | O,
): options is AuthoringOptions {
	return Object.getOwnPropertyDescriptor(options, 'fields') !== undefined;
}

/** Concise class authoring; low-level definitions remain an explicit extension point. */
function defineModel<F extends ModelFields, K extends keyof F & string = 'id' & keyof F & string>(
	options: ModelClassOptions<F, K>,
): AuthoredModelClass<InferModelFields<F>, K, Model<InferModelFields<F>, K>>;
function defineModel<
	R extends object,
	K extends keyof R & string,
	M extends Model<R, K>,
	T extends BaseRepository<R, K>,
	const D extends readonly AnyServiceToken[],
>(options: DefinitionOptions<R, K, M, T, D>): ModelDefinition<R, K, M>;
function defineModel<
	R extends object,
	K extends keyof R & string,
	M extends Model<R, K>,
	T extends BaseRepository<R, K>,
	const D extends readonly AnyServiceToken[],
>(options: AuthoringOptions | DefinitionOptions<R, K, M, T, D>): unknown {
	// Inspect descriptors so selecting the authoring path never invokes metadata getters. Each
	// path validates its own options at runtime; the overloads only pick the static view.
	if (hasOwnFields(options)) {
		return defineAuthoredModel(options);
	}

	return defineModelDefinition(options);
}

/** Declare an ordinary model without selecting a database session or constructing entities. */
function createModel<R extends object, K extends keyof R & string>(options: {
	name: string;
	table: TableDefinition<R, K>;
	attributes: ModelAttributeOptions<R>;
	aliases?: readonly string[];
	observers?: readonly ServiceToken<ModelObserver<Model<R, K>>>[];
	scopes?: readonly ((query: RepositoryQuery<R, K>) => RepositoryQuery<R, K>)[];
}): ModelDefinition<R, K, Model<R, K>> & {
	readonly repository: RepositoryDefinition<R, K, BaseRepository<R, K>>;
} {
	const prototype = Object.getPrototypeOf(options);

	if (prototype !== Object.prototype && prototype !== null) {
		throw new TypeError('Metadata must be a plain record.');
	}

	for (const key of Reflect.ownKeys(options)) {
		const descriptor = Object.getOwnPropertyDescriptor(options, key);

		if (
			typeof key !== 'string' ||
			!['name', 'table', 'attributes', 'aliases', 'observers', 'scopes'].includes(key) ||
			!descriptor ||
			!('value' in descriptor)
		) {
			throw new TypeError('Invalid model declaration field.');
		}
	}

	if (typeof options.name !== 'string' || !options.name.trim()) {
		throw new TypeError('Model names must be nonempty strings.');
	}

	const repository = defineRepository({
		name: `${options.name}.repository`,
		table: options.table,
		dependencies: [],
		create: (binding) => new BaseRepository(binding),
	});

	const attributes: ModelAttributeOptions<R> = Object.create(
		Object.getPrototypeOf(options.attributes),
		{
			timestamps: { value: false, enumerable: true, configurable: true },
			...Object.getOwnPropertyDescriptors(options.attributes),
		},
	);

	const construct = builtinModelConstructor(
		(state: ModelState<R>, binding: ModelBinding<R, K, BaseRepository<R, K>>) =>
			new Model(state, binding),
	);

	return defineModelDefinition({
		name: options.name,
		repository,
		dependencies: [],
		aliases: options.aliases,
		observers: options.observers,
		scopes: options.scopes,
		attributes,
		construct,
	});
}

export { createModel, defineModel };
