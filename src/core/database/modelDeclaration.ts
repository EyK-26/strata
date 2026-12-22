import type {
	ModelAttributeOptions,
	ModelBinding,
	ModelDefinition,
	ModelState,
} from '@getstrata/core/database/definitions';
import { defineModel as defineModelDefinition } from '@getstrata/core/database/definitions';

import { builtinModelConstructor } from '#strata-orm-internal';

import type { AnyServiceToken } from '../contracts/token';

import { Model } from './model.ts';
import type {
	AuthoredModelClass,
	InferModelFields,
	ModelClassOptions,
	ModelFields,
} from './modelAuthoring';
import { defineAuthoredModel } from './modelAuthoring';

type AuthoringOptions = ModelClassOptions<ModelFields, string>;

type DefinitionOptions<
	R extends object,
	K extends keyof R & string,
	M extends Model<R, K>,
	D extends readonly AnyServiceToken[],
> = Parameters<typeof defineModelDefinition<R, K, M, D>>[0];

type TableModelOptions<R extends object, K extends keyof R & string> = Omit<
	DefinitionOptions<R, K, Model<R, K>, readonly []>,
	'construct' | 'dependencies'
> & {
	construct?: never;
	dependencies?: readonly [];
};

/** Select the class authoring path without invoking metadata accessors. */
function hasOwnFields<O extends object>(
	options: AuthoringOptions | O,
): options is AuthoringOptions {
	return Object.getOwnPropertyDescriptor(options, 'fields') !== undefined;
}

function hasOwnConstructor<
	R extends object,
	K extends keyof R & string,
	M extends Model<R, K>,
	D extends readonly AnyServiceToken[],
>(
	options: TableModelOptions<R, K> | DefinitionOptions<R, K, M, D>,
): options is DefinitionOptions<R, K, M, D> {
	return Object.getOwnPropertyDescriptor(options, 'construct') !== undefined;
}

/** Authors a class with inferred attributes and direct model operations. */
function defineModel<F extends ModelFields, K extends keyof F & string = 'id' & keyof F & string>(
	options: ModelClassOptions<F, K>,
): AuthoredModelClass<InferModelFields<F>, K, Model<InferModelFields<F>, K>>;
/** Declares a model over existing table metadata. */
function defineModel<R extends object, K extends keyof R & string>(
	options: TableModelOptions<R, K>,
): ModelDefinition<R, K, Model<R, K>>;
/** Supplies a custom constructor and its application-owned dependencies. */
function defineModel<
	R extends object,
	K extends keyof R & string,
	M extends Model<R, K>,
	const D extends readonly AnyServiceToken[],
>(options: DefinitionOptions<R, K, M, D>): ModelDefinition<R, K, M>;
function defineModel<
	R extends object,
	K extends keyof R & string,
	M extends Model<R, K>,
	const D extends readonly AnyServiceToken[],
>(options: AuthoringOptions | TableModelOptions<R, K> | DefinitionOptions<R, K, M, D>): unknown {
	if (hasOwnFields(options)) {
		return defineAuthoredModel(options);
	}

	return hasOwnConstructor(options) ? defineModelDefinition(options) : defineTableModel(options);
}

function defineTableModel<R extends object, K extends keyof R & string>(
	options: TableModelOptions<R, K>,
): ModelDefinition<R, K, Model<R, K>> {
	const prototype = Object.getPrototypeOf(options);

	if (prototype !== Object.prototype && prototype !== null) {
		throw new TypeError('Metadata must be a plain record.');
	}

	for (const key of Reflect.ownKeys(options)) {
		const descriptor = Object.getOwnPropertyDescriptor(options, key);

		if (
			typeof key !== 'string' ||
			![
				'name',
				'table',
				'attributes',
				'aliases',
				'observers',
				'scopes',
				'hooks',
				'effects',
				'dependencies',
			].includes(key) ||
			!descriptor ||
			!('value' in descriptor)
		) {
			throw new TypeError('Invalid model declaration field.');
		}
	}

	if (typeof options.name !== 'string' || !options.name.trim()) {
		throw new TypeError('Model names must be nonempty strings.');
	}

	const attributes: ModelAttributeOptions<R> = Object.create(
		Object.getPrototypeOf(options.attributes),
		{
			timestamps: { value: false, enumerable: true, configurable: true },
			...Object.getOwnPropertyDescriptors(options.attributes),
		},
	);

	const construct = builtinModelConstructor(
		(state: ModelState<R>, binding: ModelBinding<R, K>) => new Model(state, binding),
	);

	return defineModelDefinition({
		...options,
		dependencies: options.dependencies ?? [],
		attributes,
		construct,
	});
}

export { defineModel };
