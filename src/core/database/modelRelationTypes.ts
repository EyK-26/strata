import type { ModelDefinition } from './definitions';
import type { Model } from './model';
import type { AuthoredModelClass } from './modelAuthoring';
import type { ModelAttributes } from './modelQuery';
import type { AnyRelationQuery, RelatedRecord } from './relations/shared';
import type { ModelWhere, ModelWriteValues } from './types';

type DeclaredRelationMethod<TModel> = {
	[K in Exclude<keyof TModel, keyof Model<object, never>> & string]: TModel[K] extends () => {
		kind: AnyRelationQuery['kind'];
		get(): Promise<unknown>;
	}
		? K
		: never;
}[Exclude<keyof TModel, keyof Model<object, never>> & string];

/** An erased model can still resolve relation names at runtime. */
type ModelRelationName<TModel> = string extends keyof ModelAttributes<TModel>
	? string
	: DeclaredRelationMethod<TModel>;

type ModelRelationPath<TModel> =
	ModelRelationName<TModel> | `${ModelRelationName<TModel>}.${string}`;

type ModelRelationInput<TModel> = ModelRelationPath<TModel> | readonly ModelRelationPath<TModel>[];

type ModelRelationFor<TModel, Name extends string> = Name extends keyof TModel
	? TModel[Name] extends () => infer TQuery
		? TQuery
		: AnyRelationQuery
	: AnyRelationQuery;

type LoadedModelRelation<TModel, Name extends string> =
	ModelRelationFor<TModel, Name> extends { get(): Promise<infer TLoaded> }
		? ModelRelationFor<TModel, Name> extends { kind: 'morphTo' }
			? TLoaded | Record<string, unknown>
			: TLoaded
		: unknown;

type RelationValue<V, M> = V extends RelatedRecord[] ? M[] : V extends RelatedRecord ? M : V;

type RelationQueryShape = { get(): Promise<RelatedRecord | RelatedRecord[] | null> };

type BuilderMethod =
	'where' | 'orderBy' | 'limit' | 'withPivotValues' | 'latestOfMany' | 'oldestOfMany' | 'snapshot';

type ModelMethod = 'get' | 'first' | 'create' | 'createMany' | 'save';

/** Class-reference relations retain the subclass through terminals and builder chaining. */
type ModelRelation<Q extends RelationQueryShape, M extends object> = Omit<
	Q,
	BuilderMethod | ModelMethod | 'then'
> & {
	[P in keyof Q as P extends BuilderMethod | ModelMethod ? P : never]: P extends 'where'
		? (where: ModelWhere<ModelAttributes<M>>) => ModelRelation<Q, M>
		: P extends 'create'
			? (values?: ModelWriteValues<ModelAttributes<M>>) => Promise<M>
			: P extends 'createMany'
				? (values: readonly ModelWriteValues<ModelAttributes<M>>[]) => Promise<M[]>
				: P extends 'save'
					? (model: M | ModelWriteValues<ModelAttributes<M>>) => Promise<M>
					: Q[P] extends (...args: infer A) => infer R
						? P extends BuilderMethod
							? (...args: A) => ModelRelation<Q, M>
							: (...args: A) => Promise<RelationValue<Awaited<R>, M>>
						: never;
} & PromiseLike<RelationValue<Awaited<ReturnType<Q['get']>>, M>>;

/** A related model by definition, authored class, registered name, or lazy reference. */
type RelatedRef<
	TRelated extends object,
	RelatedKey extends keyof TRelated & string,
	M extends Model<TRelated, RelatedKey> = Model<TRelated, RelatedKey>,
> =
	| ModelDefinition<TRelated, RelatedKey, M>
	| AuthoredModelClass<TRelated, RelatedKey, M>
	| string
	| (() => ModelDefinition<TRelated, RelatedKey, M> | AuthoredModelClass<TRelated, RelatedKey, M>);

export type {
	LoadedModelRelation,
	ModelRelation,
	ModelRelationFor,
	ModelRelationInput,
	ModelRelationName,
	RelatedRef,
};
