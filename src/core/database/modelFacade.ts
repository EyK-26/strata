import { isDeepStrictEqual } from 'node:util';

import type {
	ModelBinding,
	ModelDefinition,
	ModelState,
} from '@getstrata/core/database/definitions';
import { isUniqueConstraintError, RecordNotFoundError } from '@getstrata/core/database/errors';

import { getBindingPorts } from '#strata-orm-internal';

import type { KeysetOptions } from '../pagination/index.ts';

import type BaseRepository from './baseRepository.ts';
import { Model } from './model.ts';
import { getModelBinding, inspectModelState } from './modelAccess.ts';
import {
	applyCasts,
	type LoadedAttributes,
	type ModelCasts,
	snapshotAttributes,
} from './modelAttributes.ts';
import type { AuthoredModelClass } from './modelAuthoring';
import { createOwnedModel } from './modelPersistence.ts';
import {
	type AnyModel,
	type ModelAttributes,
	type ModelIdentifier,
	ModelQuery,
	type RelationNameInput,
	snapshotModelQuery,
} from './modelQuery.ts';
import type { RelatedRef } from './modelRelationTypes';
import { snapshotQueryPlan } from './queryPlanSnapshot.ts';
import type { AnyRelationQuery, RelatedModelClass } from './relationQuery.ts';
import type { RepositoryQuery } from './repositoryQuery.ts';
import type { ModelWhere, ModelWriteValues, QueryOptions, QueryWhere } from './types.ts';

/*
 * The static/query facade bound to one model definition: attribute metadata, hydration,
 * scoping, and the query/terminal statics (find, where, chunk, firstOrCreate, ...).
 */

function resolveRelated<
	TRelated extends object,
	RelatedKey extends keyof TRelated & string,
	M extends Model<TRelated, RelatedKey>,
>(
	owner: Model<object, never>,
	related: RelatedRef<TRelated, RelatedKey, M>,
): RelatedModelClass<TRelated, RelatedKey> {
	return modelFacade(owner).resolveRelated(related) as RelatedModelClass<TRelated, RelatedKey>;
}

function morphClassOf(model: object): string {
	return modelFacade(model).name;
}

function modelStatics(model: object): BoundModelFacade<Record<string, unknown>, 'id', AnyModel> {
	return model as BoundModelFacade<Record<string, unknown>, 'id', AnyModel>;
}

function modelFacade(entity: object): BoundModelFacade<Record<string, unknown>, 'id', AnyModel> {
	return new BoundModelFacade(getModelBinding(entity as AnyModel));
}

class BoundModelFacade<R extends object, K extends keyof R & string, M extends Model<R, K>> {
	declare readonly prototype: M;
	readonly #binding: ModelBinding<R, K, BaseRepository<R, K>>;
	constructor(binding: ModelBinding<R, K, BaseRepository<R, K>>) {
		this.#binding = binding;
	}
	get binding(): ModelBinding<R, K, BaseRepository<R, K>> {
		return this.#binding;
	}
	get definition(): ModelDefinition<R, K, M> {
		const definition = getBindingPorts(this.binding).modelDefinition;

		if (!definition) {
			throw new TypeError('A model requires a registered definition.');
		}

		// Existential recovery: the ports carry the binding's own model definition with its
		// type parameters erased; the facade was created for exactly that definition.
		return definition as ModelDefinition<R, K, M>;
	}
	get name(): string {
		return this.definition.name;
	}
	get $fillable(): readonly string[] | undefined {
		return this.definition.attributes.fillable;
	}
	get $guarded(): readonly string[] | true | undefined {
		return this.definition.attributes.guarded;
	}
	get $casts(): ModelCasts {
		return this.definition.attributes.casts ?? {};
	}
	get $timestamps(): boolean {
		return this.definition.attributes.timestamps ?? true;
	}
	get $hidden(): readonly string[] | undefined {
		return this.definition.attributes.hidden;
	}
	get $visible(): readonly string[] | undefined {
		return this.definition.attributes.visible;
	}
	get $appends(): readonly string[] | undefined {
		return this.definition.attributes.appends;
	}
	repository(): BaseRepository<R, K> {
		getBindingPorts(this.binding).assertActive();

		return this.binding.repository;
	}
	scopeQuery<A extends object, B extends keyof A & string>(
		query: RepositoryQuery<A, B>,
	): RepositoryQuery<A, B> {
		getBindingPorts(this.binding).assertActive();
		let scoped = query;

		for (const scope of getBindingPorts(this.binding).scopes) {
			scoped = (scope(scoped) as RepositoryQuery<A, B>).protectWhere();
		}

		return scoped;
	}
	hydrateAttributes<A extends object>(values: A): A {
		return applyCasts(values as LoadedAttributes, this.$casts, 'hydrate') as A;
	}
	dehydrateAttributes(values: LoadedAttributes): Promise<LoadedAttributes> {
		let captured: LoadedAttributes;

		try {
			getBindingPorts(this.binding).assertActive();
			captured = snapshotAttributes(values);
		} catch (error) {
			return this.binding.run(() => {
				throw error;
			});
		}

		return this.binding.run(async () => {
			const cast = await applyCasts(captured, this.$casts, 'dehydrate');

			const hook = getBindingPorts(this.binding).dehydrate;

			const written = hook ? await hook(snapshotAttributes(cast) as Readonly<Partial<R>>) : cast;

			return snapshotAttributes(written as LoadedAttributes);
		});
	}
	hydrate(values: R, exists = true): M {
		const ports = getBindingPorts(this.binding);

		ports.assertActive();

		if (!ports.construct) {
			throw new TypeError('A model requires a prepared constructor.');
		}

		const attributes = this.hydrateAttributes(
			snapshotAttributes(values as LoadedAttributes),
		) as Partial<R>;

		return ports.construct(
			{
				attributes,
				original: snapshotAttributes(attributes as LoadedAttributes) as Partial<R>,
				exists,
				hidden: [],
				visible: undefined,
				appends: [],
			},
			undefined,
		) as M;
	}
	newRecord(values: Partial<R>): M {
		return this.hydrate(values as R, false);
	}
	bind(source: NoInfer<M>): M {
		const sourceBinding = getModelBinding(source);

		const from = getBindingPorts(sourceBinding);

		const target = getBindingPorts(this.binding);

		if (
			from.app !== target.app ||
			from.pool !== target.pool ||
			sourceBinding.definition !== this.binding.definition ||
			!isDeepStrictEqual(from.tenant, target.tenant)
		) {
			throw new TypeError('Model binding authority mismatch.');
		}

		from.assertBindable(source);
		target.assertActive();

		if (!target.construct) {
			throw new TypeError('A model requires a prepared constructor.');
		}

		return target.construct(inspectModelState(source as never) as ModelState<R>, source) as M;
	}
	resolveRelated<A extends object, B extends keyof A & string, Related extends Model<A, B>>(
		reference: RelatedRef<A, B, Related>,
	): RelatedModelClass<A, B> {
		const definition =
			typeof reference === 'function' && !(reference.prototype instanceof Model)
				? (reference as () => ModelDefinition<A, B, Related> | AuthoredModelClass<A, B, Related>)()
				: reference;

		// RelatedModelClass reads related records through `get(key: string)`; Model<A, B>.get only
		// admits `keyof A`, which TS cannot relate while A is generic. Model.get accepts any string
		// at runtime, so the bound model does satisfy the structural view.
		return getBindingPorts(this.binding).model(
			definition as ModelDefinition<A, B, Related> | AuthoredModelClass<A, B, Related> | string,
		) as unknown as RelatedModelClass<A, B>;
	}
	private terminal<V, A>(
		work: (facade: BoundModelFacade<R, K, M>, input: A, query: ModelQuery<M>) => Promise<V>,
		input: A,
	): Promise<V> {
		let captured: A;

		let query: ModelQuery<M>;

		try {
			getBindingPorts(this.binding).assertActive();
			captured = snapshotQueryPlan(input);
			query = snapshotModelQuery(this.query());
		} catch (error) {
			return this.binding.run(() => {
				throw error;
			});
		}

		return this.binding.run(() => work(this, captured, query));
	}
	createOwned(values: Partial<R>, forced: Partial<R> = {}): Promise<M> {
		return createOwnedModel(this, values, forced);
	}
	query<TModel extends object>(this: { prototype: TModel }): ModelQuery<TModel>;
	query(this: object): ModelQuery {
		const repository = modelStatics(this).repository();

		const scopeQuery = BoundModelFacade.prototype.scopeQuery<Record<string, unknown>, 'id'>;

		return new ModelQuery(this, scopeQuery.call(this, repository.query()));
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
	newFromRecord(this: object, record: object, exists = true): Model<Record<string, unknown>, 'id'> {
		return modelStatics(this).hydrate(record as Record<string, unknown>, exists) as AnyModel;
	}

	/** Trusted SQL/driver/partial-record hydration. Callers own shape and completeness. */
	newFromTrustedRecord<TModel extends object>(
		this: { prototype: TModel },
		record: object,
		exists?: boolean,
	): TModel;
	newFromTrustedRecord(this: object, record: object, exists = true): AnyModel {
		return modelStatics(this).hydrate(record as Record<string, unknown>, exists);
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

		return facade.createOwned(attributes, forced) as Promise<AnyModel>;
	}

	with<TModel extends object>(
		this: { prototype: TModel },
		...relations: RelationNameInput[]
	): ModelQuery<TModel>;
	with(this: object, ...relations: RelationNameInput[]): ModelQuery {
		return (BoundModelFacade.prototype.query as (this: object) => ModelQuery)
			.call(this)
			.with(...relations);
	}

	withTrashed<TModel extends object>(this: { prototype: TModel }): ModelQuery<TModel>;
	withTrashed(this: object): ModelQuery {
		return (BoundModelFacade.prototype.query as (this: object) => ModelQuery)
			.call(this)
			.withTrashed();
	}

	onlyTrashed<TModel extends object>(this: { prototype: TModel }): ModelQuery<TModel>;
	onlyTrashed(this: object): ModelQuery {
		return (BoundModelFacade.prototype.query as (this: object) => ModelQuery)
			.call(this)
			.onlyTrashed();
	}

	chunk<TModel extends object>(
		this: { prototype: TModel },
		count: number,
		// biome-ignore lint/suspicious/noConfusingVoidType: Existing chunk callbacks may return no value.
		callback: (models: TModel[]) => Promise<boolean | void>,
	): Promise<void>;
	chunk(
		this: object,
		count: number,
		// biome-ignore lint/suspicious/noConfusingVoidType: Existing chunk callbacks may return no value.
		callback: (models: Array<Model<Record<string, unknown>, 'id'>>) => Promise<boolean | void>,
	): Promise<void> {
		return modelStatics(this).terminal(
			async (facade, input, capturedQuery) => {
				const statics = modelStatics(facade);

				await capturedQuery.query.chunk(input.count, async (rows) => {
					return await input.callback(
						rows.map(
							(row) => statics.newFromRecord(row, true) as Model<Record<string, unknown>, 'id'>,
						),
					);
				});
			},
			{ count, callback },
		);
	}

	keysetPaginate<TModel extends object>(
		this: { prototype: TModel },
		options: KeysetOptions<ModelAttributes<TModel>>,
	) {
		return (BoundModelFacade.prototype.query as (this: object) => ModelQuery<TModel>)
			.call(this)
			.keysetPaginate(options);
	}

	cursorPaginate<TModel extends object>(
		this: { prototype: TModel },
		options: { perPage: number; cursor?: unknown },
	): Promise<{
		data: TModel[];
		meta: { per_page: number; next_cursor: unknown; prev_cursor: unknown; has_more: boolean };
	}>;
	cursorPaginate(
		this: object,
		options: { perPage: number; cursor?: unknown },
	): Promise<{
		data: Array<Model<Record<string, unknown>, 'id'>>;
		meta: { per_page: number; next_cursor: unknown; prev_cursor: unknown; has_more: boolean };
	}> {
		return modelStatics(this).terminal(
			async (facade, input, capturedQuery) => {
				const statics = modelStatics(facade);

				const page = await capturedQuery.query.cursorPaginate({
					perPage: input.options.perPage,
					cursor: input.options.cursor as never,
				});

				return {
					data: page.data.map(
						(row) => statics.newFromRecord(row, true) as Model<Record<string, unknown>, 'id'>,
					),
					meta: page.meta,
				};
			},
			{ options },
		);
	}

	whereHas<TModel extends object>(
		this: { prototype: TModel },
		name: string,
		constrain?: (query: AnyRelationQuery) => void,
	): ModelQuery<TModel>;
	whereHas(this: object, name: string, constrain?: (query: AnyRelationQuery) => void): ModelQuery {
		return (BoundModelFacade.prototype.query as (this: object) => ModelQuery)
			.call(this)
			.whereHas(name, constrain);
	}

	has<TModel extends object>(this: { prototype: TModel }, name: string): ModelQuery<TModel>;
	has(this: object, name: string): ModelQuery {
		return (BoundModelFacade.prototype.query as (this: object) => ModelQuery).call(this).has(name);
	}

	doesntHave<TModel extends object>(this: { prototype: TModel }, name: string): ModelQuery<TModel>;
	doesntHave(this: object, name: string): ModelQuery {
		return (BoundModelFacade.prototype.query as (this: object) => ModelQuery)
			.call(this)
			.doesntHave(name);
	}

	whereDoesntHave<TModel extends object>(
		this: { prototype: TModel },
		name: string,
		constrain?: (query: AnyRelationQuery) => void,
	): ModelQuery<TModel>;
	whereDoesntHave(
		this: object,
		name: string,
		constrain?: (query: AnyRelationQuery) => void,
	): ModelQuery {
		return (BoundModelFacade.prototype.query as (this: object) => ModelQuery)
			.call(this)
			.whereDoesntHave(name, constrain);
	}

	find<TModel extends object>(
		this: { prototype: TModel },
		id: NoInfer<ModelIdentifier<TModel>>,
	): Promise<TModel | null>;
	find(this: object, id: unknown): Promise<Model<Record<string, unknown>, 'id'> | null> {
		return modelStatics(this).terminal(
			async (facade, input, capturedQuery) => {
				const primaryKey = modelStatics(facade).repository().getTable().primaryKey;

				return capturedQuery.where({ [primaryKey]: input.id } as QueryWhere<object>).first();
			},
			{ id },
		);
	}

	findOrFail<TModel extends object>(
		this: { prototype: TModel },
		id: NoInfer<ModelIdentifier<TModel>>,
		errorFactory?: (id: unknown) => Error,
	): Promise<TModel>;
	findOrFail(
		this: object,
		id: unknown,
		errorFactory?: (id: unknown) => Error,
	): Promise<Model<Record<string, unknown>, 'id'>> {
		return modelStatics(this).terminal(
			async (facade, input, capturedQuery) => {
				const model = await capturedQuery.find(input.id);

				if (model) {
					return model;
				}

				throw (
					input.errorFactory?.(input.id) ??
					new RecordNotFoundError(
						`${(facade as { name: string }).name} ${String(input.id)} not found.`,
					)
				);
			},
			{ id, errorFactory },
		);
	}

	all<TModel extends object>(
		this: { prototype: TModel },
		options?: Omit<QueryOptions<ModelAttributes<TModel>>, 'where' | 'select'>,
	): Promise<TModel[]>;
	all(
		this: object,
		options: Omit<QueryOptions<object>, 'where'> = {},
	): Promise<Array<Model<Record<string, unknown>, 'id'>>> {
		return modelStatics(this).terminal(
			async (_facade, input, capturedQuery) => {
				let query = capturedQuery;

				if (input.options.orderBy) {
					query = query.orderBy(input.options.orderBy);
				}

				if (input.options.limit !== undefined) {
					query = query.limit(input.options.limit);
				}

				return query.get();
			},
			{ options },
		);
	}

	where<TModel extends object>(
		this: { prototype: TModel },
		where: NoInfer<ModelWhere<ModelAttributes<TModel>>>,
	): ModelQuery<TModel>;
	where(this: object, where: QueryWhere<object>): ModelQuery {
		return (BoundModelFacade.prototype.query as (this: object) => ModelQuery)
			.call(this)
			.where(where);
	}

	count(this: object): Promise<number> {
		return modelStatics(this).terminal(async (_facade, _input, capturedQuery) => {
			return capturedQuery.count();
		}, {});
	}

	pluck(this: object, column: string): Promise<unknown[]>;
	pluck(this: object, column: string, keyBy: string): Promise<Map<unknown, unknown>>;
	pluck(this: object, column: string, keyBy?: string): Promise<unknown[] | Map<unknown, unknown>> {
		const query = (BoundModelFacade.prototype.query as (this: object) => ModelQuery).call(this);

		return keyBy === undefined ? query.pluck(column) : query.pluck(column, keyBy);
	}

	value(this: object, column: string): Promise<unknown> {
		return (BoundModelFacade.prototype.query as (this: object) => ModelQuery)
			.call(this)
			.value(column);
	}

	firstWhere<TModel extends object>(
		this: { prototype: TModel },
		where: NoInfer<ModelWhere<ModelAttributes<TModel>>>,
		options?: Omit<QueryOptions<ModelAttributes<TModel>>, 'where' | 'select'>,
	): Promise<TModel | null>;
	firstWhere(
		this: object,
		where: QueryWhere<object>,
		options: Omit<QueryOptions<object>, 'where'> = {},
	): Promise<Model<Record<string, unknown>, 'id'> | null> {
		return modelStatics(this).terminal(
			async (_facade, input, capturedQuery) => {
				let query = capturedQuery.where(input.where);

				if (input.options.orderBy) {
					query = query.orderBy(input.options.orderBy);
				}

				return query.first();
			},
			{ where, options },
		);
	}

	firstOrNew<TModel extends object>(
		this: { prototype: TModel },
		where: NoInfer<ModelWhere<ModelAttributes<TModel>>>,
		values?: NoInfer<ModelWriteValues<ModelAttributes<TModel>>>,
	): Promise<TModel>;
	firstOrNew(
		this: object,
		where: QueryWhere<object>,
		values: Record<string, unknown> = {},
	): Promise<Model<Record<string, unknown>, 'id'>> {
		return modelStatics(this).terminal(
			async (facade, input, capturedQuery) => {
				const existing = await snapshotModelQuery(capturedQuery).whereDynamic(input.where).first();

				if (existing) {
					return existing;
				}

				return modelStatics(facade).newFromRecord({ ...input.where, ...input.values }, false);
			},
			{ where, values },
		);
	}

	firstOrCreate<TModel extends object>(
		this: { prototype: TModel },
		where: NoInfer<ModelWhere<ModelAttributes<TModel>>>,
		values?: NoInfer<ModelWriteValues<ModelAttributes<TModel>>>,
	): Promise<TModel>;
	firstOrCreate(
		this: object,
		where: QueryWhere<object>,
		values: Record<string, unknown> = {},
	): Promise<Model<Record<string, unknown>, 'id'>> {
		return modelStatics(this).terminal(
			async (facade, input, capturedQuery) => {
				const findExisting = () =>
					snapshotModelQuery(capturedQuery).whereDynamic(input.where).first();

				const existing = await findExisting();

				if (existing) {
					return existing;
				}

				try {
					return await (
						BoundModelFacade.prototype.create as (
							this: object,
							attributes: Record<string, unknown>,
						) => Promise<Model<Record<string, unknown>, 'id'>>
					).call(facade, { ...input.where, ...input.values });
				} catch (error) {
					if (!isUniqueConstraintError(error)) {
						throw error;
					}

					const raced = await findExisting();

					if (!raced) {
						throw error;
					}

					return raced;
				}
			},
			{ where, values },
		);
	}

	updateOrCreate<TModel extends object>(
		this: { prototype: TModel },
		where: NoInfer<ModelWhere<ModelAttributes<TModel>>>,
		values?: NoInfer<ModelWriteValues<ModelAttributes<TModel>>>,
	): Promise<TModel>;
	updateOrCreate(
		this: object,
		where: QueryWhere<object>,
		values: Record<string, unknown> = {},
	): Promise<Model<Record<string, unknown>, 'id'>> {
		return modelStatics(this).terminal(
			async (facade, input, capturedQuery) => {
				const existing = await snapshotModelQuery(capturedQuery).whereDynamic(input.where).first();

				if (existing) {
					return existing.update(input.values);
				}

				return (
					BoundModelFacade.prototype.create as (
						this: object,
						attributes: Record<string, unknown>,
					) => Promise<Model<Record<string, unknown>, 'id'>>
				).call(facade, { ...input.where, ...input.values });
			},
			{ where, values },
		);
	}
}

function createBoundModel<R extends object, K extends keyof R & string, M extends Model<R, K>>(
	binding: ModelBinding<R, K, BaseRepository<R, K>>,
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
