import type {
	AnyModelDefinition,
	ModelAttributeOptions,
	ModelBinding,
	ModelHooks,
	ModelObserver,
	ModelState,
} from '@getstrata/core/database/definitions';
import { defineModel as defineDefinition } from '@getstrata/core/database/definitions';

import { Model } from '#strata-orm-runtime';

import type { ServiceToken } from '../contracts/token';

import { snapshotTable } from './definitionSnapshot';
import type { CastType } from './modelAttributes';
import type { TableDefinition } from './table';

const fieldBrand: unique symbol = Symbol('database.model.field');

declare const modelClassType: unique symbol;
declare const fieldValueType: unique symbol;

type ModelFieldKind = 'number' | 'string';

/** A typed SQL attribute declaration. Migrations still own the database schema. */
interface ModelField<T> {
	/** Runtime marker checked by {@link isModelField}; it carries no value. */
	readonly [fieldBrand]: undefined;
	/** Type-only: the attribute's value type. Never present at runtime. */
	readonly [fieldValueType]?: T;
	readonly cast?: CastType;
	readonly kind?: ModelFieldKind;
	nullable(): ModelField<T | null>;
}

function modelField<T>(options: { cast?: CastType; kind?: ModelFieldKind } = {}): ModelField<T> {
	return Object.freeze({
		[fieldBrand]: undefined,
		...options,
		nullable: () => modelField<T | null>(options),
	});
}

/** `fieldBrand` is module-private, so only {@link modelField} builds frozen objects carrying it. */
function isModelField(value: unknown): value is ModelField<unknown> {
	return (
		typeof value === 'object' &&
		value !== null &&
		Object.isFrozen(value) &&
		Object.hasOwn(value, fieldBrand)
	);
}

const field = Object.freeze({
	string: () => modelField<string>({ kind: 'string' }),
	number: () => modelField<number>({ kind: 'number' }),
	boolean: () => modelField<boolean>(),
	nullable: <T>(value: ModelField<T>): ModelField<T | null> => value.nullable(),
	timestamp: () => modelField<Date | string>(),
	date: () => modelField<Date | string>(),
	json: <T = unknown>() => modelField<T>({ cast: 'json' }),
	binary: () => modelField<Uint8Array>(),
});

type ModelFields = Readonly<Record<string, ModelField<unknown>>>;

type InferModelFields<F extends ModelFields> = {
	-readonly [P in keyof F]: F[P] extends ModelField<infer T> ? T : never;
};

interface AuthoredModelClass<R extends object, K extends keyof R & string, M extends Model<R, K>> {
	new (state: ModelState<R>, binding: ModelBinding<R, K>): M;
	readonly prototype: M;
	readonly query: typeof Model.query;
	readonly where: typeof Model.where;
	readonly with: typeof Model.with;
	readonly find: typeof Model.find;
	readonly findOrFail: typeof Model.findOrFail;
	readonly create: typeof Model.create;
	readonly all: typeof Model.all;
	readonly count: typeof Model.count;
	readonly firstWhere: typeof Model.firstWhere;
	readonly firstOrNew: typeof Model.firstOrNew;
	readonly firstOrCreate: typeof Model.firstOrCreate;
	readonly updateOrCreate: typeof Model.updateOrCreate;
	readonly withCount: typeof Model.withCount;
	readonly whereHas: typeof Model.whereHas;
	readonly exists: typeof Model.exists;
	readonly insertMany: typeof Model.insertMany;
	readonly withTrashed: typeof Model.withTrashed;
	readonly onlyTrashed: typeof Model.onlyTrashed;
	readonly [modelClassType]: { readonly row: R; readonly key: K };
}

/** Erased registration identity; generic session overloads recover the concrete class. */
interface AnyModelClass {
	readonly prototype: object;
	readonly [modelClassType]: { readonly row: object; readonly key: string };
}

type ClassModelRow<C extends AnyModelClass> = C[typeof modelClassType]['row'];

type ClassModelKey<C extends AnyModelClass> = C[typeof modelClassType]['key'] &
	keyof ClassModelRow<C> &
	string;

type ClassModelInstance<C extends AnyModelClass> = C['prototype'] &
	Model<ClassModelRow<C>, ClassModelKey<C>>;

type ModelClassOptions<
	F extends ModelFields,
	K extends keyof F & string = 'id' & keyof F & string,
> = {
	table: string;
	fields: F;
	primaryKey?: K;
	name?: string;
	defaultOrderBy?: TableDefinition<InferModelFields<F>, K>['defaultOrderBy'];
	softDeletes?: TableDefinition<InferModelFields<F>, K>['softDeletes'];
} & ('id' extends keyof F ? unknown : { primaryKey: K });

interface ClassDeclaration {
	readonly table: TableDefinition<Record<string, unknown>, string>;
	readonly name?: string;
	readonly casts: Readonly<Record<string, CastType>>;
	readonly fieldKinds: Readonly<Partial<Record<string, ModelFieldKind>>>;
}

const declarations = new WeakMap<object, ClassDeclaration>();

function ownRecord(input: unknown): Record<string, unknown> {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new TypeError('Model metadata must be a plain record.');
	}

	const prototype = Object.getPrototypeOf(input);

	if (prototype !== Object.prototype && prototype !== null) {
		throw new TypeError('Model metadata must be a plain record.');
	}

	const result: Record<string, unknown> = Object.create(null);

	for (const key of Reflect.ownKeys(input)) {
		const descriptor = Object.getOwnPropertyDescriptor(input, key);

		if (typeof key !== 'string' || !descriptor || !('value' in descriptor)) {
			throw new TypeError('Model metadata accessors are unsupported.');
		}

		result[key] = descriptor.value;
	}

	return result;
}

function defineAuthoredModel<
	F extends ModelFields,
	K extends keyof F & string = 'id' & keyof F & string,
>(
	options: ModelClassOptions<F, K>,
): AuthoredModelClass<InferModelFields<F>, K, Model<InferModelFields<F>, K>> {
	const values = ownRecord(options);

	if (
		Object.keys(values).some(
			(key) =>
				!['table', 'fields', 'primaryKey', 'name', 'defaultOrderBy', 'softDeletes'].includes(key),
		)
	) {
		throw new TypeError('Unknown class model option.');
	}

	if (typeof values.table !== 'string' || !values.table.trim()) {
		throw new TypeError('Model table must be a nonempty string.');
	}

	const fields = ownRecord(values.fields);

	const columns = Object.keys(fields);

	const casts: Record<string, CastType> = Object.create(null);

	const fieldKinds: Partial<Record<string, ModelFieldKind>> = Object.create(null);

	for (const [name, value] of Object.entries(fields)) {
		if (!name || !isModelField(value)) {
			throw new TypeError('Expected a typed model field.');
		}

		const cast = value.cast;

		if (cast) {
			casts[name] = cast;
		}

		if (value.kind) {
			fieldKinds[name] = value.kind;
		}
	}

	const primaryKey = values.primaryKey ?? 'id';

	if (typeof primaryKey !== 'string' || !columns.includes(primaryKey)) {
		throw new TypeError('Model primary key must be a declared field.');
	}

	const table = snapshotTable({
		name: values.table,
		primaryKey,
		columns,
		defaultOrderBy: values.defaultOrderBy,
		softDeletes: values.softDeletes,
	} as TableDefinition<Record<string, unknown>, string>);

	const name = values.name;

	if (name !== undefined && (typeof name !== 'string' || !name.trim())) {
		throw new TypeError('Model name must be a nonempty string.');
	}

	class AuthoredModel extends Model<InferModelFields<F>, K> {}

	declarations.set(
		AuthoredModel,
		Object.freeze({
			table,
			...(name === undefined ? {} : { name }),
			casts: Object.freeze(casts),
			fieldKinds: Object.freeze(fieldKinds),
		}),
	);

	// `[modelClassType]` is a type-only brand; the class has every runtime member of the view.
	return AuthoredModel as AuthoredModelClass<InferModelFields<F>, K, Model<InferModelFields<F>, K>>;
}

function declarationFor(value: unknown): ClassDeclaration | undefined {
	if (typeof value !== 'function') {
		return undefined;
	}

	for (
		let current: object | null = value;
		typeof current === 'function';
		current = Object.getPrototypeOf(current)
	) {
		const declaration = declarations.get(current);

		if (declaration) {
			return declaration;
		}
	}

	return undefined;
}

function isModelClass(value: unknown): value is AnyModelClass {
	return declarationFor(value) !== undefined;
}

type ErasedModelClass = AuthoredModelClass<
	Record<string, unknown>,
	string,
	Model<Record<string, unknown>, string>
>;

/** A declaration is only recorded for classes {@link defineAuthoredModel} built, and their subclasses. */
function isAuthoredModelClass(value: unknown): value is ErasedModelClass {
	return declarationFor(value) !== undefined;
}

function staticValue(model: object, key: string): unknown {
	for (
		let current: object | null = model;
		typeof current === 'function';
		current = Object.getPrototypeOf(current)
	) {
		const descriptor = Object.getOwnPropertyDescriptor(current, key);

		if (descriptor) {
			if (!('value' in descriptor)) {
				throw new TypeError('Model metadata accessors are unsupported.');
			}

			return descriptor.value;
		}
	}

	return undefined;
}

/**
 * The class's own `name`, read without running accessors. A non-string name is rejected with the
 * error {@link defineDefinition} raises for any unusable definition name.
 */
function staticName(model: object): string {
	const name = staticValue(model, 'name');

	if (typeof name !== 'string') {
		throw new TypeError('Definition name must be nonempty.');
	}

	return name;
}

/** Called once per registry snapshot, never during session lookup or relation resolution. */
function createClassModelDefinition(model: AnyModelClass): AnyModelDefinition {
	const declaration = declarationFor(model);

	if (!declaration || !isAuthoredModelClass(model)) {
		throw new TypeError('Expected an authored model class.');
	}

	if ('$scopes' in model) {
		throw new TypeError(
			'Static $scopes is unsupported. Use a reusable query function or register scopes on a model definition.',
		);
	}

	const name = declaration.name ?? staticName(model);

	const attributes: Record<string, unknown> = { timestamps: true, casts: declaration.casts };

	for (const key of [
		'fillable',
		'guarded',
		'casts',
		'timestamps',
		'hidden',
		'visible',
		'appends',
	]) {
		const value = staticValue(model, `$${key}`);

		if (value !== undefined) {
			attributes[key] = key === 'casts' ? { ...declaration.casts, ...ownRecord(value) } : value;
		}
	}

	return defineDefinition({
		name,
		table: declaration.table,
		hooks: staticValue(model, '$hooks') as ModelHooks<Record<string, unknown>, string> | undefined,
		dependencies: [],
		attributes: attributes as ModelAttributeOptions<Record<string, unknown>>,
		aliases: staticValue(model, '$aliases') as readonly string[] | undefined,
		observers: staticValue(model, '$observers') as
			readonly ServiceToken<ModelObserver<Model<Record<string, unknown>, string>>>[] | undefined,
		construct: (state, binding) => new model(state, binding),
	});
}

/** Immutable table declaration for bootstrap integrations; performs no database work. */
function modelTable<C extends AnyModelClass>(
	model: C,
): Readonly<TableDefinition<ClassModelRow<C>, ClassModelKey<C>>> {
	const declaration = declarationFor(model);

	if (!declaration) {
		throw new TypeError('Expected an authored model class.');
	}

	return declaration.table as Readonly<TableDefinition<ClassModelRow<C>, ClassModelKey<C>>>;
}

/** Read the declared scalar kind for scaffolding. No database or application is needed. */
function modelFieldKind(model: AnyModelClass, column: string): ModelFieldKind | undefined {
	return declarationFor(model)?.fieldKinds[column];
}

export type {
	AnyModelClass,
	AuthoredModelClass,
	ClassModelInstance,
	ClassModelKey,
	ClassModelRow,
	InferModelFields,
	ModelClassOptions,
	ModelField,
	ModelFields,
};
export {
	createClassModelDefinition,
	defineAuthoredModel,
	field,
	isModelClass,
	modelFieldKind,
	modelTable,
};
