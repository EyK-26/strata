import type { TableBinding } from '@getstrata/core/database/definitions';

import { getBindingPorts } from '#strata-orm-internal';

import type { Model } from './model.ts';
import type { ModelPort } from './modelAccess.ts';
import { snapshotAttributes } from './modelAttributes.ts';
import {
	flattenRelationNames,
	type LoadableModel,
	loadNested,
	type RelationNameInput,
	resolveModelRelation,
} from './modelQuery.ts';
import { capQueryLimit } from './queryClauses.ts';
import { snapshotQueryPlan } from './queryPlanSnapshot.ts';
import type { AnyRelationQuery } from './relations/shared.ts';
import type {
	BelongsToManyRelation,
	BelongsToRelation,
	HasManyRelation,
	HasOneRelation,
} from './relationships.ts';
import { getByRelationKey } from './relationships.ts';
import { assertRelatedTable } from './tablePorts.ts';
import { getTableBinding, prepareRelation, type TableQuery } from './tableQuery.ts';
import { loadBelongsTo, loadBelongsToMany, loadHasMany } from './tableRelationLoaders.ts';
import type { QueryOptions } from './types.ts';

/*
 * Eager loaders behind Model.loadHasMany/loadHasOne/loadBelongsTo/
 * loadBelongsToMany. Each reads a snapshot of the owner's attributes inside its binding.
 */

function readTerminal<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	A extends { as: string },
	V,
>(
	owner: Model<TEntity, PrimaryKey>,
	port: ModelPort<TEntity, PrimaryKey>,
	prepare: () => A,
	work: (attributes: TEntity, input: A) => Promise<V>,
): Promise<V> {
	let attributes: TEntity;

	let input: A;

	try {
		getBindingPorts(port.binding).assertEditable(owner);
		attributes = snapshotAttributes(port.ownAttributes());
		input = snapshotQueryPlan(prepare());

		if (input.as in owner) {
			throw new TypeError(
				`The relation alias "${input.as}" already exists on the model. Choose a distinct alias.`,
			);
		}
	} catch (error) {
		return port.binding.run(() => {
			throw error;
		});
	}

	return port.binding.run(() => work(attributes, input));
}

/**
 * Remembers a loaded relation on its owner under the caller's alias. TypeScript widens a computed
 * key of generic type `Alias` to a string index signature, so it cannot see that the assigned
 * object has exactly the `as` key; this is the one place the loaders claim that shape.
 */
function assignRelation<Self extends object, Alias extends string, V>(
	owner: Self,
	as: Alias,
	loaded: V,
): Self & Record<Alias, V> {
	return Object.assign(owner, { [as]: loaded }) as Self & Record<Alias, V>;
}

function relatedBinding<
	R extends object,
	K extends keyof R & string,
	A extends object,
	B extends keyof A & string,
>(query: TableQuery<R, K>, owner: TableBinding<A, B>): TableBinding<R, K> {
	const binding = getTableBinding(query);

	assertRelatedTable(owner, binding);

	return binding;
}

function loadHasManyInto<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	Self extends Model<TEntity, PrimaryKey>,
	TChild extends object,
	ChildKey extends keyof TChild & string,
	LocalKey extends keyof TEntity & string,
	ForeignKey extends keyof TChild & string,
	Alias extends string,
>(
	owner: Self,
	port: ModelPort<TEntity, PrimaryKey>,
	as: Alias,
	relation: HasManyRelation<TEntity, TChild, LocalKey, ForeignKey>,
	child: TableQuery<TChild, ChildKey>,
	options: Omit<QueryOptions<TChild>, 'where'>,
): Promise<Self & Record<Alias, TChild[]>> {
	return readTerminal(
		owner,
		port,
		() => ({
			as,
			relation,
			options: prepareRelation(child, options),
		}),
		async (attributes, plan) => {
			const grouped = await loadHasMany(
				relatedBinding(child, port.binding),
				[attributes],
				plan.relation,
				plan.options,
			);

			const loaded = getByRelationKey(grouped, attributes[plan.relation.localKey]) ?? [];

			return assignRelation(owner, plan.as, loaded);
		},
	);
}

function loadHasOneInto<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	Self extends Model<TEntity, PrimaryKey>,
	TChild extends object,
	ChildKey extends keyof TChild & string,
	LocalKey extends keyof TEntity & string,
	ForeignKey extends keyof TChild & string,
	Alias extends string,
>(
	owner: Self,
	port: ModelPort<TEntity, PrimaryKey>,
	as: Alias,
	relation: HasOneRelation<TEntity, TChild, LocalKey, ForeignKey>,
	child: TableQuery<TChild, ChildKey>,
	options: Omit<QueryOptions<TChild>, 'where'>,
): Promise<Self & Record<Alias, TChild | undefined>> {
	return readTerminal(
		owner,
		port,
		() => ({
			as,
			relation,
			options: prepareRelation(child, { ...options, limit: capQueryLimit(options.limit, 1) }),
		}),
		async (attributes, plan) => {
			const grouped = await loadHasMany(
				relatedBinding(child, port.binding),
				[attributes],
				// A has-one loads exactly like a has-many and keeps the first match.
				{ ...plan.relation, type: 'hasMany' },
				plan.options,
			);

			const loaded = getByRelationKey(grouped, attributes[plan.relation.localKey])?.[0];

			return assignRelation(owner, plan.as, loaded);
		},
	);
}

function loadBelongsToInto<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	Self extends Model<TEntity, PrimaryKey>,
	TParent extends object,
	ForeignKey extends keyof TEntity & string,
	OwnerKey extends keyof TParent & string,
	Alias extends string,
>(
	owner: Self,
	port: ModelPort<TEntity, PrimaryKey>,
	as: Alias,
	relation: BelongsToRelation<TEntity, TParent, ForeignKey, OwnerKey>,
	parent: TableQuery<TParent, OwnerKey>,
	options: Omit<QueryOptions<TParent>, 'where'>,
): Promise<Self & Record<Alias, TParent | undefined>> {
	return readTerminal(
		owner,
		port,
		() => ({
			as,
			relation,
			options: prepareRelation(parent, options),
		}),
		async (attributes, plan) => {
			const grouped = await loadBelongsTo(
				port.binding,
				[attributes],
				plan.relation,
				getTableBinding(parent),
				plan.options,
			);

			const loaded = getByRelationKey(grouped, attributes[plan.relation.foreignKey]);

			return assignRelation(owner, plan.as, loaded);
		},
	);
}

function loadBelongsToManyInto<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	Self extends Model<TEntity, PrimaryKey>,
	TRelated extends object,
	Pivot extends object,
	ParentKey extends keyof TEntity & string,
	RelatedKey extends keyof TRelated & string,
	ForeignPivotKey extends keyof Pivot & string,
	RelatedPivotKey extends keyof Pivot & string,
	Alias extends string,
>(
	owner: Self,
	port: ModelPort<TEntity, PrimaryKey>,
	as: Alias,
	relation: BelongsToManyRelation<
		TEntity,
		TRelated,
		Pivot,
		ParentKey,
		RelatedKey,
		ForeignPivotKey,
		RelatedPivotKey
	>,
	related: TableQuery<TRelated, RelatedKey>,
	options: Omit<QueryOptions<TRelated>, 'where'>,
): Promise<Self & Record<Alias, TRelated[]>> {
	return readTerminal(
		owner,
		port,
		() => ({
			as,
			relation,
			options: prepareRelation(related, options),
		}),
		async (attributes, plan) => {
			const grouped = await loadBelongsToMany(
				port.binding,
				[attributes],
				plan.relation,
				getTableBinding(related),
				plan.options,
			);

			const parentId = attributes[plan.relation.parentKey];

			const loaded = getByRelationKey(grouped, parentId) ?? [];

			return assignRelation(owner, plan.as, loaded);
		},
	);
}

/** Load relations by method name (dot paths load nested) and remember them on the owner. */
function loadRelations<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	Self extends Model<TEntity, PrimaryKey>,
>(
	owner: Self,
	port: ModelPort<TEntity, PrimaryKey>,
	names: RelationNameInput[],
	missingOnly = false,
): Promise<Self> {
	let plan: Array<{ name: string; query: AnyRelationQuery }>;

	try {
		getBindingPorts(port.binding).assertEditable(owner);
		plan = flattenRelationNames(names).map((name) => {
			const root = name.split('.')[0] ?? name;

			return { name, query: resolveModelRelation(owner, root).snapshot() };
		});
	} catch (error) {
		return port.binding.run(() => {
			throw error;
		});
	}

	return port.binding.run(async () => {
		for (const { name, query } of plan) {
			if (name.includes('.')) {
				// Erasure: the owner's row and key types are invariant in Model, so no generic
				// owner is assignable to the erased loading surface it implements.
				await loadNested(owner as LoadableModel, name, query);
			} else if (!missingOnly || port.relations()[name] === undefined) {
				port.relations()[name] = await query.get();
			}
		}

		return owner;
	});
}

export { loadBelongsToInto, loadBelongsToManyInto, loadHasManyInto, loadHasOneInto, loadRelations };
