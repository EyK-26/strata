import type { TableBinding } from './definitions.ts';
import { EAGER_ROW_NUMBER } from './query.ts';
import { capQueryLimit } from './queryClauses.ts';
import { membership } from './queryExpression.ts';
import { assertRelationOwnerAlias, attachNested } from './relationPlan.ts';
import {
	buildHasManyThroughQuery,
	buildPivotLookupQuery,
	THROUGH_PARENT_ALIAS,
} from './relationQueries.ts';
import {
	type BelongsToManyRelation,
	type BelongsToRelation,
	getByRelationKey,
	type HasManyRelation,
	type HasManyThroughRelation,
	indexBelongsToManyRelation,
	indexBelongsToRelation,
	indexHasManyRelation,
	indexHasManyThroughRelation,
	indexMorphManyRelation,
	indexMorphToRelation,
	type MorphManyRelation,
	type MorphOneRelation,
	type MorphToRelation,
	relationMatchKey,
} from './relationships.ts';
import {
	assertRelatedTable,
	hydrateRow,
	keyWhere,
	openRow,
	RELATION_WINDOW,
	type RelationWindowOptions,
} from './tablePorts.ts';
import { findRowsWhere } from './tableReads.ts';
import type { QueryOptions, QueryWhere } from './types.ts';

/** Batch relation reads and assembly of results by parent key. */

async function findRelationRows<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	binding: TableBinding<TEntity, PrimaryKey>,
	where: QueryWhere<TEntity>,
	options: Omit<QueryOptions<TEntity>, 'where'>,
	foreignKey: string,
): Promise<TEntity[]> {
	if (options.limit === undefined && options.offset === undefined) {
		return findRowsWhere(binding, where, options);
	}

	const bounded: RelationWindowOptions<TEntity> = {
		...options,
		[RELATION_WINDOW]: { table: binding.table.name, column: foreignKey },
	};

	return findRowsWhere(binding, where, bounded);
}

export async function loadHasMany<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	TParent extends object,
	LocalKey extends keyof TParent & string,
	ForeignKey extends keyof TEntity & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	parents: readonly TParent[],
	relation: HasManyRelation<TParent, TEntity, LocalKey, ForeignKey>,
	options: Omit<QueryOptions<TEntity>, 'where'>,
): Promise<Map<TParent[LocalKey], TEntity[]>> {
	const parentIds = [
		...new Set(
			parents
				.map((parent) => parent[relation.localKey])
				.filter((key) => key !== null && key !== undefined),
		),
	];

	if (parentIds.length === 0) {
		return indexHasManyRelation(parents, [], relation);
	}

	const where = keyWhere<TEntity>({ [relation.foreignKey]: membership(parentIds) });

	const children = await findRelationRows(binding, where, options, relation.foreignKey);

	return indexHasManyRelation(parents, children, relation);
}

export async function findHasManyThrough<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	TParent extends object,
	LocalKey extends keyof TParent & string,
	FirstKey extends string,
	SecondLocalKey extends string,
	SecondKey extends keyof TEntity & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	parentId: unknown,
	relation: HasManyThroughRelation<TParent, TEntity, LocalKey, FirstKey, SecondLocalKey, SecondKey>,
	options: QueryOptions<TEntity>,
): Promise<TEntity[]> {
	// A key-only parent stub: the loader reads nothing from parents but the local key.
	const parent: Record<string, unknown> = { [relation.localKey]: parentId };

	const grouped = await loadHasManyThrough<
		TEntity,
		PrimaryKey,
		Record<string, unknown>,
		LocalKey,
		FirstKey,
		SecondLocalKey,
		SecondKey
	>(binding, [parent], relation, options);

	return getByRelationKey(grouped, parentId) ?? [];
}

export async function loadHasManyThrough<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	TParent extends object,
	LocalKey extends keyof TParent & string,
	FirstKey extends string,
	SecondLocalKey extends string,
	SecondKey extends keyof TEntity & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	parents: readonly TParent[],
	relation: HasManyThroughRelation<TParent, TEntity, LocalKey, FirstKey, SecondLocalKey, SecondKey>,
	options: QueryOptions<TEntity>,
): Promise<Map<TParent[LocalKey], TEntity[]>> {
	const parentIds = [
		...new Set(
			parents
				.map((parent) => parent[relation.localKey])
				.filter((key) => key !== null && key !== undefined),
		),
	];

	if (parentIds.length === 0) {
		return indexHasManyThroughRelation(parents, [], relation);
	}

	if (options.joins?.some((join) => join.table === relation.throughTable)) {
		throw new Error(
			'A relation query joins the through table twice; use an explicitly aliased correlated predicate instead.',
		);
	}

	const dialect = binding.dialect;

	const ownerAlias = relation.throughParentKey ?? THROUGH_PARENT_ALIAS;

	assertRelationOwnerAlias(options, ownerAlias);

	const statement = buildHasManyThroughQuery(dialect, binding.table, relation, parentIds, options);

	if (options.limit === 0) {
		return indexHasManyThroughRelation(parents, [], relation);
	}

	const children = await binding.session.execute<TEntity & Record<string, unknown>>(statement);

	if (options.limit !== undefined || options.offset !== undefined) {
		for (const child of children) {
			delete child[EAGER_ROW_NUMBER];
		}
	}

	return indexHasManyThroughRelation(
		parents,
		(
			await attachNested(
				options,
				children.map((row) => hydrateRow(binding, row, ownerAlias)),
			)
		).map(openRow),
		relation,
	);
}

export async function loadBelongsTo<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	TChild extends object,
	TParent extends object,
	ForeignKey extends keyof TChild & string,
	OwnerKey extends keyof TParent & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	children: readonly TChild[],
	relation: BelongsToRelation<TChild, TParent, ForeignKey, OwnerKey>,
	parentBinding: TableBinding<TParent, OwnerKey>,
	options: Omit<QueryOptions<TParent>, 'where'>,
): Promise<Map<TChild[ForeignKey], TParent>> {
	assertRelatedTable(binding, parentBinding);
	const ownerIds = [
		...new Set(
			children
				.map((child) => child[relation.foreignKey])
				.filter((key) => key !== null && key !== undefined),
		),
	];

	if (ownerIds.length === 0) {
		return new Map();
	}

	const parents = await findRelationRows(
		parentBinding,
		keyWhere<TParent>({ [relation.ownerKey]: membership(ownerIds) }),
		options,
		relation.ownerKey,
	);

	return indexBelongsToRelation(children, parents, relation);
}

export async function loadMorphMany<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	TParent extends object,
	LocalKey extends keyof TParent & string,
	MorphTypeKey extends keyof TEntity & string,
	MorphIdKey extends keyof TEntity & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	parents: readonly TParent[],
	relation: MorphManyRelation<TParent, TEntity, LocalKey, MorphTypeKey, MorphIdKey>,
	options: Omit<QueryOptions<TEntity>, 'where'>,
): Promise<Map<TParent[LocalKey], TEntity[]>> {
	const parentIds = [
		...new Set(
			parents
				.map((parent) => parent[relation.localKey])
				.filter((key) => key !== null && key !== undefined),
		),
	];

	if (parentIds.length === 0) {
		return indexMorphManyRelation(parents, [], relation);
	}

	const children = await findRelationRows(
		binding,
		keyWhere<TEntity>({
			[relation.morphTypeKey]: relation.morphType,
			[relation.morphIdKey]: membership(parentIds),
		}),
		options,
		relation.morphIdKey,
	);

	return indexMorphManyRelation(parents, children, relation);
}

export async function loadMorphOne<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	TParent extends object,
	LocalKey extends keyof TParent & string,
	MorphTypeKey extends keyof TEntity & string,
	MorphIdKey extends keyof TEntity & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	parents: readonly TParent[],
	relation: MorphOneRelation<TParent, TEntity, LocalKey, MorphTypeKey, MorphIdKey>,
	options: Omit<QueryOptions<TEntity>, 'where'>,
): Promise<Map<TParent[LocalKey], TEntity | undefined>> {
	const grouped = await loadMorphMany(
		binding,
		parents,
		// The many-loader keys only on localKey/morph keys/morphType, which morphOne shares.
		{ ...relation, type: 'morphMany' },
		{ ...options, limit: capQueryLimit(options.limit, 1) },
	);

	const result = new Map<TParent[LocalKey], TEntity | undefined>();

	for (const parent of parents) {
		const matches = getByRelationKey(grouped, parent[relation.localKey]) ?? [];

		result.set(parent[relation.localKey], matches[0]);
	}

	return result;
}

export async function loadMorphTo<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	TChild extends object,
	TParent extends object,
	MorphTypeKey extends keyof TChild & string,
	MorphIdKey extends keyof TChild & string,
	OwnerKey extends keyof TParent & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	children: readonly TChild[],
	relation: MorphToRelation<TChild, MorphTypeKey, MorphIdKey>,
	bindingsByType: ReadonlyMap<string, TableBinding<TParent, OwnerKey>>,
	options: ReadonlyMap<string, QueryOptions<TParent>>,
): Promise<Map<TChild[MorphIdKey], TParent>> {
	for (const related of bindingsByType.values()) {
		assertRelatedTable(binding, related);
	}

	if (children.length === 0) {
		return new Map();
	}

	const idsByType = new Map<string, Set<TChild[MorphIdKey]>>();

	for (const child of children) {
		const morphType = String(child[relation.morphTypeKey]);

		const morphId = child[relation.morphIdKey];

		if (morphId === null || morphId === undefined) {
			continue;
		}

		const ids = idsByType.get(morphType) ?? new Set<TChild[MorphIdKey]>();

		ids.add(morphId);
		idsByType.set(morphType, ids);
	}

	const parentsByType = new Map<string, Map<string, TParent>>();

	await Promise.all(
		[...idsByType.entries()].map(async ([morphType, ids]) => {
			const parentBinding = bindingsByType.get(morphType);

			if (!parentBinding) {
				return;
			}

			const ownerKey = parentBinding.table.primaryKey;

			const parents = await findRelationRows(
				parentBinding,
				keyWhere<TParent>({ [ownerKey]: membership([...ids]) }),
				options.get(morphType) ?? {},
				ownerKey,
			);

			const indexed = new Map<string, TParent>();

			for (const parent of parents) {
				indexed.set(relationMatchKey(parent[ownerKey]), parent);
			}

			parentsByType.set(morphType, indexed);
		}),
	);

	return indexMorphToRelation(children, parentsByType, relation);
}

export async function loadBelongsToMany<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	TParent extends object,
	TRelated extends object,
	Pivot extends object,
	ParentKey extends keyof TParent & string,
	RelatedKey extends keyof TRelated & string,
	ForeignPivotKey extends keyof Pivot & string,
	RelatedPivotKey extends keyof Pivot & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	parents: readonly TParent[],
	relation: BelongsToManyRelation<
		TParent,
		TRelated,
		Pivot,
		ParentKey,
		RelatedKey,
		ForeignPivotKey,
		RelatedPivotKey
	>,
	relatedBinding: TableBinding<TRelated, RelatedKey>,
	options: Omit<QueryOptions<TRelated>, 'where'>,
): Promise<Map<TParent[ParentKey], TRelated[]>> {
	assertRelatedTable(binding, relatedBinding);
	const parentIds = [
		...new Set(
			parents
				.map((parent) => parent[relation.parentKey])
				.filter((key) => key !== null && key !== undefined),
		),
	];

	if (parentIds.length === 0) {
		return indexBelongsToManyRelation(parents, [], [], relation);
	}

	const limited = options.limit !== undefined || options.offset !== undefined;

	const ownerAlias = '__strata_pivot_parent_id';

	if (limited) {
		assertRelationOwnerAlias(options, ownerAlias);
	}

	const dialect = binding.dialect;

	const statement = buildPivotLookupQuery(dialect, relation, parentIds);

	const pivotRows = await binding.session.execute<Pivot>(statement);

	if (pivotRows.length === 0) {
		return indexBelongsToManyRelation(parents, [], [], relation);
	}

	const relatedIds = [
		...new Set(
			pivotRows
				.map((row) => row[relation.relatedPivotKey])
				.filter((key) => key !== null && key !== undefined),
		),
	];

	if (relatedIds.length === 0) {
		return indexBelongsToManyRelation(parents, [], [], relation);
	}

	const partition = {
		table: relation.pivotTable,
		column: relation.foreignPivotKey,
		ownerAlias,
	};

	let bounded: RelationWindowOptions<TRelated> = options;

	if (limited && options.joins?.length) {
		bounded = {
			...options,
			[RELATION_WINDOW]: {
				...partition,
				pivot: {
					relatedKey: relation.relatedKey,
					relatedPivotKey: relation.relatedPivotKey,
					parentIds,
				},
			},
		};
	} else if (limited) {
		bounded = {
			...options,
			joins: [
				{
					type: 'inner',
					table: relation.pivotTable,
					on: [
						{
							left: {
								table: relatedBinding.table.name,
								column: relation.relatedKey,
							},
							right: {
								table: relation.pivotTable,
								column: relation.relatedPivotKey,
							},
						},
					],
				},
			],
			whereNodes: [
				...(options.whereNodes ?? []),
				{
					kind: 'and',
					where: keyWhere<TRelated>({
						[`${relation.pivotTable}.${relation.foreignPivotKey}`]: membership(parentIds),
					}),
				},
			],
			[RELATION_WINDOW]: partition,
		};
	}

	const relatedRows = await findRowsWhere(
		relatedBinding,
		keyWhere<TRelated>({ [relation.relatedKey]: membership(relatedIds) }),
		bounded,
	);

	if (limited) {
		return indexHasManyThroughRelation(
			parents,
			relatedRows.map((row) => openRow(row)),
			{
				type: 'hasManyThrough',
				name: relation.name,
				localKey: relation.parentKey,
				throughTable: relation.pivotTable,
				firstKey: relation.foreignPivotKey,
				secondLocalKey: relation.relatedPivotKey,
				secondKey: relation.relatedKey,
				throughParentKey: ownerAlias,
			},
		);
	}

	return indexBelongsToManyRelation(parents, pivotRows, relatedRows, relation);
}
