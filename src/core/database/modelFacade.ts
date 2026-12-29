import type { KeysetOptions } from '../pagination/index.ts';

import type { BoundModel, ModelBinding } from './definitions';
import { isUniqueConstraintError, QueryInputError } from './errors';
import type { Model } from './model.ts';
import { getModelBinding, isModelSubclass } from './modelAccess.ts';
import { assignableValues, assignedValues } from './modelAttributes.ts';
import type { AuthoredModelClass } from './modelAuthoring';
import { ModelMapper } from './modelMapper.ts';
import { createOwnedModel, insertOwnedModels } from './modelPersistence.ts';
import {
	type AnyModel,
	type ModelAttributes,
	type ModelIdentifier,
	ModelQuery,
	snapshotModelQuery,
} from './modelQuery.ts';
import type { RelationNameInput } from './modelRelationLoader';
import type {
	ModelRelationFor,
	ModelRelationInput,
	ModelRelationName,
	RelatedRef,
} from './modelRelationTypes';
import { getBindingPorts, type Session, takeInput } from './ormInternal';
import { assertWriteData, isDatabaseScalar } from './queryExpression.ts';
import { snapshotQueryPlan } from './queryPlanSnapshot.ts';
import { assertWhereObject } from './queryWhere.ts';
import type { RelatedModelClass } from './relations/shared.ts';
import type {
	ModelMatch,
	ModelWhere,
	ModelWriteValues,
	NumericAggregateValue,
	QueryWhere,
	ScalarAggregateValue,
} from './types.ts';

/*
 * The static facade bound to one model definition: scoping and the query/terminal statics
 * (find, where, chunk, firstOrCreate, ...), over the mapper's metadata and hydration.
 */

function resolveRelated<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	TRelated extends object,
	RelatedKey extends keyof TRelated & string,
	M extends Model<TRelated, RelatedKey>,
>(
	owner: Model<TEntity, PrimaryKey>,
	related: RelatedRef<TRelated, RelatedKey, M>,
): RelatedModelClass<TRelated, RelatedKey> {
	return modelFacade(owner).resolveRelated(related);
}

/** The only callable RelatedRef members are authored classes (Model subclasses) and thunks. */
function isLazyRelatedRef<
	A extends object,
	B extends keyof A & string,
	Related extends Model<A, B>,
>(reference: RelatedRef<A, B, Related>): reference is () => AuthoredModelClass<A, B, Related> {
	return typeof reference === 'function' && !isModelSubclass(reference);
}

function morphClassOf<R extends object, K extends keyof R & string>(model: Model<R, K>): string {
	return modelFacade(model).name;
}

/**
 * The query/terminal statics run with `this` bound to a facade, and ModelQuery keeps the facade it
 * was built from as `object`. The class check is real; row and key types are erased to the
 * `Record<string, unknown>` view because one implementation serves every bound model.
 */
function modelStatics<R extends object, K extends keyof R & string, M extends Model<R, K>>(
	model: BoundModel<R, K, M>,
): BoundModelFacade<R, K, M>;
function modelStatics(model: object): BoundModelFacade<Record<string, unknown>, 'id', AnyModel>;
function modelStatics(model: object): object {
	if (!(model instanceof BoundModelFacade)) {
		throw new TypeError('Expected a bound model facade.');
	}

	return model;
}

function modelFacade<R extends object, K extends keyof R & string>(
	entity: Model<R, K>,
): BoundModelFacade<R, K, Model<R, K>> {
	return new BoundModelFacade(getModelBinding(entity));
}

/** A match column the model does not let a call assign is refused by the insert, if there is one. */
function creationInput(
	facade: ModelMapper<Record<string, unknown>, 'id', AnyModel>,
	input: { match: ModelMatch<Record<string, unknown>>; values: Record<string, unknown> },
): typeof input {
	const { match, values } = input;

	assertWhereObject(match);
	assertWriteData(values);
	const given = assignableValues(facade, values);

	const keys = Reflect.ownKeys(match);

	if (!keys.length) {
		throw new QueryInputError('Matching requires at least one model column.');
	}

	for (const column of keys) {
		if (typeof column !== 'string' || !facade.binding.table.columns.includes(column)) {
			throw new QueryInputError(`Match key must be a model column: ${String(column)}.`);
		}

		if (!isDatabaseScalar(match[column])) {
			throw new QueryInputError(`Match value for ${column} must be a scalar for direct equality.`);
		}
	}

	return { match, values: given };
}

class BoundModelFacade<
	R extends object,
	K extends keyof R & string,
	M extends Model<R, K>,
> extends ModelMapper<R, K, M> {
	override on(session: Session): BoundModelFacade<R, K, M> {
		return new BoundModelFacade(getBindingPorts(this.binding).onSession(session));
	}
	resolveRelated<A extends object, B extends keyof A & string, Related extends Model<A, B>>(
		reference: RelatedRef<A, B, Related>,
	): RelatedModelClass<A, B> {
		const model = isLazyRelatedRef(reference) ? reference() : reference;

		return modelStatics(getBindingPorts(this.binding).model(model));
	}
	private terminal<V, A>(
		work: (facade: BoundModelFacade<R, K, M>, input: A, query: ModelQuery<M>) => Promise<V>,
		input: A,
		accept = (given: A) => given,
	): Promise<V> {
		return takeInput(
			() => {
				getBindingPorts(this.binding).assertActive();

				return {
					captured: snapshotQueryPlan(accept(input)),
					query: snapshotModelQuery(this.query()),
				};
			},
			({ captured, query }) => this.binding.run(() => work(this, captured, query)),
		);
	}
	createOwned(values: Partial<R>, forced: Partial<R> = {}): Promise<M> {
		return createOwnedModel(this, values, forced);
	}
	newQuery(): ModelQuery<Model<R, K>> {
		return this.query<Model<R, K>>();
	}
	query<TModel extends object>(this: { prototype: TModel }): ModelQuery<TModel>;
	query(this: object): ModelQuery {
		return new ModelQuery(this, modelStatics(this).tableQuery());
	}

	newFromRecord<TModel extends object>(
		this: { prototype: TModel },
		record: NoInfer<ModelWriteValues<ModelAttributes<TModel>>>,
		exists: false,
	): TModel;
	newFromRecord<TModel extends object>(
		this: { prototype: TModel },
		record: NoInfer<ModelAttributes<TModel>>,
		exists?: boolean,
	): TModel;
	newFromRecord(this: object, record: Record<string, unknown>, exists = true): AnyModel {
		return exists ? modelStatics(this).hydrate(record) : modelStatics(this).newRecord(record);
	}

	/** Trusted SQL/driver/partial-record hydration. Callers own shape and completeness. */
	newFromTrustedRecord<TModel extends object>(
		this: { prototype: TModel },
		record: object,
		exists?: boolean,
	): TModel;
	newFromTrustedRecord(this: object, record: Record<string, unknown>, exists = true): AnyModel {
		return modelStatics(this).hydrate(record, exists);
	}

	create<TModel extends object>(
		this: { prototype: TModel },
		attributes: NoInfer<ModelWriteValues<ModelAttributes<TModel>>>,
		forced?: NoInfer<ModelWriteValues<ModelAttributes<TModel>>>,
	): Promise<TModel>;
	create(
		this: object,
		attributes: Record<string, unknown>,
		forced: Record<string, unknown> = {},
	): Promise<AnyModel> {
		const facade = modelStatics(this);

		return facade.createOwned(attributes, forced);
	}

	/** Insert model attributes as one atomic batch, without per-row observers or effects. */
	insertMany<TModel extends object>(
		this: { prototype: TModel },
		values: readonly NoInfer<ModelWriteValues<ModelAttributes<TModel>>>[],
	): Promise<number>;
	insertMany(this: object, values: readonly Record<string, unknown>[]): Promise<number> {
		return insertOwnedModels(modelStatics(this), values);
	}

	with<TModel extends object>(
		this: { prototype: TModel },
		...relations: ModelRelationInput<TModel>[]
	): ModelQuery<TModel>;
	with(this: object, ...relations: RelationNameInput[]): ModelQuery {
		return modelStatics(this)
			.query()
			.with(...relations);
	}

	withTrashed<TModel extends object>(this: { prototype: TModel }): ModelQuery<TModel>;
	withTrashed(this: object): ModelQuery {
		return modelStatics(this).query().withTrashed();
	}

	onlyTrashed<TModel extends object>(this: { prototype: TModel }): ModelQuery<TModel>;
	onlyTrashed(this: object): ModelQuery {
		return modelStatics(this).query().onlyTrashed();
	}

	chunk<TModel extends object>(
		this: { prototype: TModel },
		count: number,
		// biome-ignore lint/suspicious/noConfusingVoidType: Existing chunk callbacks may return no value.
		callback: (models: TModel[]) => Promise<boolean | void>,
	): Promise<void>;
	async chunk(
		this: object,
		count: number,
		// biome-ignore lint/suspicious/noConfusingVoidType: Existing chunk callbacks may return no value.
		callback: (models: AnyModel[]) => Promise<boolean | void>,
	): Promise<void> {
		return modelStatics(this).query().chunk(count, callback);
	}

	keysetPaginate<TModel extends object>(
		this: { prototype: TModel },
		options: KeysetOptions<ModelAttributes<TModel>>,
	) {
		const query = BoundModelFacade.prototype.query<TModel>;

		return query.call(this).keysetPaginate(options);
	}

	cursorPaginate<TModel extends object>(
		this: { prototype: TModel },
		options: { perPage: number; cursor?: unknown },
	): Promise<{
		data: TModel[];
		meta: { per_page: number; next_cursor: unknown; current_cursor: unknown; has_more: boolean };
	}>;
	async cursorPaginate(this: object, options: { perPage: number; cursor?: unknown }) {
		return modelStatics(this).query().cursorPaginate(options);
	}

	whereHas<TModel extends object, Name extends ModelRelationName<TModel>>(
		this: { prototype: TModel },
		name: Name,
		constrain?: (query: ModelRelationFor<TModel, Name>) => void,
	): ModelQuery<TModel>;
	whereHas(this: object, name: string, constrain?: (query: never) => void): ModelQuery {
		return modelStatics(this)
			.query()
			.whereHas(name, constrain && ((query) => Reflect.apply(constrain, undefined, [query])));
	}

	has<TModel extends object>(
		this: { prototype: TModel },
		name: ModelRelationName<TModel>,
	): ModelQuery<TModel>;
	has(this: object, name: string): ModelQuery {
		return modelStatics(this).query().has(name);
	}

	doesntHave<TModel extends object>(
		this: { prototype: TModel },
		name: ModelRelationName<TModel>,
	): ModelQuery<TModel>;
	doesntHave(this: object, name: string): ModelQuery {
		return modelStatics(this).query().doesntHave(name);
	}

	whereDoesntHave<TModel extends object, Name extends ModelRelationName<TModel>>(
		this: { prototype: TModel },
		name: Name,
		constrain?: (query: ModelRelationFor<TModel, Name>) => void,
	): ModelQuery<TModel>;
	whereDoesntHave(this: object, name: string, constrain?: (query: never) => void): ModelQuery {
		return modelStatics(this)
			.query()
			.whereDoesntHave(
				name,
				constrain && ((query) => Reflect.apply(constrain, undefined, [query])),
			);
	}

	find<TModel extends object>(
		this: { prototype: TModel },
		id: NoInfer<ModelIdentifier<TModel>>,
	): Promise<TModel | null>;
	async find(this: object, id: unknown): Promise<AnyModel | null> {
		return modelStatics(this).query().find(id);
	}

	findOrFail<TModel extends object>(
		this: { prototype: TModel },
		id: NoInfer<ModelIdentifier<TModel>>,
		errorFactory?: (id: unknown) => Error,
	): Promise<TModel>;
	async findOrFail(
		this: object,
		id: unknown,
		errorFactory?: (id: unknown) => Error,
	): Promise<AnyModel> {
		return modelStatics(this).query().findOrFail(id, errorFactory);
	}

	all<TModel extends object>(this: { prototype: TModel }): Promise<TModel[]>;
	async all(
		this: object,
		...extra: unknown[]
	): Promise<Array<Model<Record<string, unknown>, 'id'>>> {
		if (extra.length > 0) {
			return Promise.reject(
				new QueryInputError('all() takes no arguments. Use the query builder for query options.'),
			);
		}

		return modelStatics(this).query().get();
	}

	where<TModel extends object>(
		this: { prototype: TModel },
		where: NoInfer<ModelWhere<ModelAttributes<TModel>>>,
	): ModelQuery<TModel>;
	where(this: object, where: QueryWhere<object>): ModelQuery {
		return modelStatics(this).query().where(where);
	}

	async count(this: object): Promise<number> {
		return modelStatics(this).query().count();
	}

	pluck(this: object, column: string): Promise<unknown[]>;
	pluck(this: object, column: string, keyBy: string): Promise<Map<unknown, unknown>>;
	pluck(this: object, column: string, keyBy?: string): Promise<unknown[] | Map<unknown, unknown>> {
		const query = modelStatics(this).query();

		return keyBy === undefined ? query.pluck(column) : query.pluck(column, keyBy);
	}

	value(this: object, column: string): Promise<unknown> {
		return modelStatics(this).query().value(column);
	}

	sum(this: object, column: string): Promise<NumericAggregateValue> {
		return modelStatics(this).query().sum(column);
	}

	avg(this: object, column: string): Promise<NumericAggregateValue | null> {
		return modelStatics(this).query().avg(column);
	}

	min(this: object, column: string): Promise<ScalarAggregateValue | null> {
		return modelStatics(this).query().min(column);
	}

	max(this: object, column: string): Promise<ScalarAggregateValue | null> {
		return modelStatics(this).query().max(column);
	}

	firstWhere<TModel extends object>(
		this: { prototype: TModel },
		where: NoInfer<ModelWhere<ModelAttributes<TModel>>>,
	): Promise<TModel | null>;
	firstWhere(
		this: object,
		where: QueryWhere<object>,
		...extra: unknown[]
	): Promise<Model<Record<string, unknown>, 'id'> | null> {
		if (extra.length > 0) {
			return Promise.reject(
				new QueryInputError(
					'firstWhere() takes only a filter. Use the query builder for query options.',
				),
			);
		}

		return modelStatics(this).terminal(
			async (_facade, input, capturedQuery) => capturedQuery.where(input.where).first(),
			{ where },
		);
	}

	firstOrNew<TModel extends object>(
		this: { prototype: TModel },
		match: NoInfer<ModelMatch<ModelAttributes<TModel>>>,
		values?: NoInfer<ModelWriteValues<ModelAttributes<TModel>>>,
	): Promise<TModel>;
	firstOrNew(
		this: object,
		match: ModelMatch<Record<string, unknown>>,
		values: Record<string, unknown> = {},
	): Promise<Model<Record<string, unknown>, 'id'>> {
		return modelStatics(this).terminal(
			async (facade, input, capturedQuery) => {
				const existing = await snapshotModelQuery(capturedQuery).whereDynamic(input.match).first();

				if (existing) {
					return existing;
				}

				return facade.newFromRecord({ ...input.match, ...assignedValues(input.values) }, false);
			},
			{ match, values },
			(input) => creationInput(modelStatics(this), input),
		);
	}

	firstOrCreate<TModel extends object>(
		this: { prototype: TModel },
		match: NoInfer<ModelMatch<ModelAttributes<TModel>>>,
		values?: NoInfer<ModelWriteValues<ModelAttributes<TModel>>>,
	): Promise<TModel>;
	firstOrCreate(
		this: object,
		match: ModelMatch<Record<string, unknown>>,
		values: Record<string, unknown> = {},
	): Promise<Model<Record<string, unknown>, 'id'>> {
		return modelStatics(this).matchOrCreate(match, values, (model) => model);
	}

	updateOrCreate<TModel extends object>(
		this: { prototype: TModel },
		match: NoInfer<ModelMatch<ModelAttributes<TModel>>>,
		values?: NoInfer<ModelWriteValues<ModelAttributes<TModel>>>,
	): Promise<TModel>;
	updateOrCreate(
		this: object,
		match: ModelMatch<Record<string, unknown>>,
		values: Record<string, unknown> = {},
	): Promise<Model<Record<string, unknown>, 'id'>> {
		return modelStatics(this).matchOrCreate(match, values, (model, changes) =>
			model.update(changes),
		);
	}

	/**
	 * The record that matches `match`, handed to `found`, else a new one. When another writer
	 * inserts the same match first, theirs is the record that matches.
	 */
	private matchOrCreate(
		this: BoundModelFacade<Record<string, unknown>, 'id', AnyModel>,
		match: ModelMatch<Record<string, unknown>>,
		values: Record<string, unknown>,
		found: (model: AnyModel, values: Record<string, unknown>) => AnyModel | Promise<AnyModel>,
	): Promise<AnyModel> {
		return this.terminal(
			async (facade, input, capturedQuery) => {
				const findExisting = () =>
					snapshotModelQuery(capturedQuery).whereDynamic(input.match).first();

				const existing = await findExisting();

				if (existing) {
					return found(existing, input.values);
				}

				try {
					return await createOwnedModel(
						facade,
						{ ...input.match, ...assignedValues(input.values) },
						{},
						true,
					);
				} catch (error) {
					if (!isUniqueConstraintError(error)) {
						throw error;
					}

					const raced = await findExisting();

					if (!raced) {
						throw error;
					}

					return found(raced, input.values);
				}
			},
			{ match, values },
			(input) => creationInput(this, input),
		);
	}
}

function createBoundModel<R extends object, K extends keyof R & string, M extends Model<R, K>>(
	binding: ModelBinding<R, K>,
): BoundModelFacade<R, K, M> {
	return new BoundModelFacade(binding);
}

export {
	BoundModelFacade,
	createBoundModel,
	modelFacade,
	modelStatics,
	morphClassOf,
	resolveRelated,
};
