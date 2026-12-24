import type { AnyModelDefinition } from '@getstrata/core/database/definitions';

import { getBindingPorts } from '#strata-orm-internal';

import { foreignKeyFromTable, pivotTableName } from './inflection.ts';
import { Model } from './model.ts';
import { getModelBinding } from './modelAccess.ts';
import type { AnyModelClass } from './modelAuthoring';
import { modelStatics, morphClassOf, resolveRelated } from './modelFacade.ts';
import type { RelatedRef } from './modelRelationTypes';
import { resolveSoftDeleteColumn } from './query.ts';
import { BelongsToRelationQuery } from './relations/belongsTo.ts';
import { BelongsToManyRelationQuery } from './relations/belongsToMany.ts';
import { HasManyRelationQuery } from './relations/hasMany.ts';
import { HasManyThroughRelationQuery } from './relations/hasManyThrough.ts';
import { HasOneRelationQuery } from './relations/hasOne.ts';
import { MorphManyRelationQuery } from './relations/morphMany.ts';
import { MorphOneRelationQuery } from './relations/morphOne.ts';
import { MorphToRelationQuery } from './relations/morphTo.ts';
import type { RelatedModelClass } from './relations/shared.ts';
import { runtimeColumn } from './relations/shared.ts';
import {
	belongsTo,
	belongsToMany,
	hasMany,
	hasManyThrough,
	hasOne,
	morphMany,
	morphOne,
	morphTo,
} from './relationships.ts';
import type { TableDefinition } from './table';

/*
 * Relation-builder implementations behind Model's public relation methods. Model keeps the
 * overload signatures and passes its bound table metadata.
 */

function buildHasMany<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	TRelated extends object,
	RelatedKey extends keyof TRelated & string,
	M extends Model<TRelated, RelatedKey>,
>(
	owner: Model<TEntity, PrimaryKey>,
	table: TableDefinition<TEntity, PrimaryKey>,
	related: RelatedRef<TRelated, RelatedKey, M>,
	foreignKey?: keyof TRelated & string,
	localKey?: PrimaryKey,
): HasManyRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey> {
	const relatedClass = resolveRelated(owner, related);

	return new HasManyRelationQuery(
		owner,
		relatedClass,
		hasMany({
			name: relatedClass.binding.table.name,
			localKey: localKey ?? table.primaryKey,
			foreignKey: foreignKey ?? runtimeColumn<TRelated>(foreignKeyFromTable(table.name)),
		}),
	);
}

function buildHasOne<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	TRelated extends object,
	RelatedKey extends keyof TRelated & string,
	M extends Model<TRelated, RelatedKey>,
>(
	owner: Model<TEntity, PrimaryKey>,
	table: TableDefinition<TEntity, PrimaryKey>,
	related: RelatedRef<TRelated, RelatedKey, M>,
	foreignKey?: keyof TRelated & string,
	localKey?: PrimaryKey,
): HasOneRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey> {
	const relatedClass = resolveRelated(owner, related);

	return new HasOneRelationQuery(
		owner,
		relatedClass,
		hasOne({
			name: relatedClass.binding.table.name,
			localKey: localKey ?? table.primaryKey,
			foreignKey: foreignKey ?? runtimeColumn<TRelated>(foreignKeyFromTable(table.name)),
		}),
	);
}

function buildBelongsTo<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	TRelated extends object,
	RelatedKey extends keyof TRelated & string,
	M extends Model<TRelated, RelatedKey>,
>(
	owner: Model<TEntity, PrimaryKey>,
	related: RelatedRef<TRelated, RelatedKey, M>,
	foreignKey?: keyof TEntity & string,
	ownerKey?: RelatedKey,
): BelongsToRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey> {
	const relatedClass = resolveRelated(owner, related);

	const relatedTable = relatedClass.binding.table;

	return new BelongsToRelationQuery(
		owner,
		relatedClass,
		belongsTo({
			name: relatedTable.name,
			foreignKey: foreignKey ?? runtimeColumn<TEntity>(foreignKeyFromTable(relatedTable.name)),
			ownerKey: ownerKey ?? relatedTable.primaryKey,
		}),
	);
}

function buildHasManyThrough<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	TRelated extends object,
	TThrough extends object,
	RelatedKey extends keyof TRelated & string,
	ThroughKey extends keyof TThrough & string,
	M extends Model<TRelated, RelatedKey>,
	ThroughM extends Model<TThrough, ThroughKey>,
>(
	owner: Model<TEntity, PrimaryKey>,
	table: TableDefinition<TEntity, PrimaryKey>,
	related: RelatedRef<TRelated, RelatedKey, M>,
	through: RelatedRef<TThrough, ThroughKey, ThroughM>,
	firstKey?: string,
	secondKey?: keyof TRelated & string,
	localKey?: PrimaryKey,
	secondLocalKey?: ThroughKey,
): HasManyThroughRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey> {
	const relatedClass = resolveRelated(owner, related);

	const throughClass = resolveRelated(owner, through);

	const throughTable = throughClass.binding.table;

	return new HasManyThroughRelationQuery(
		owner,
		relatedClass,
		hasManyThrough({
			name: relatedClass.binding.table.name,
			throughTable: throughTable.name,
			throughDeletedAt: resolveSoftDeleteColumn(throughTable) ?? undefined,
			localKey: localKey ?? table.primaryKey,
			firstKey: firstKey ?? foreignKeyFromTable(table.name),
			secondLocalKey: secondLocalKey ?? throughTable.primaryKey,
			secondKey: secondKey ?? runtimeColumn<TRelated>(foreignKeyFromTable(throughTable.name)),
		}),
	);
}

function buildBelongsToMany<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	TRelated extends object,
	RelatedKey extends keyof TRelated & string,
	Pivot extends object,
	M extends Model<TRelated, RelatedKey>,
>(
	owner: Model<TEntity, PrimaryKey>,
	table: TableDefinition<TEntity, PrimaryKey>,
	related: RelatedRef<TRelated, RelatedKey, M>,
	pivotTable?: string,
	foreignPivotKey?: keyof Pivot & string,
	relatedPivotKey?: keyof Pivot & string,
): BelongsToManyRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey, Pivot> {
	const relatedClass = resolveRelated(owner, related);

	const relatedTable = relatedClass.binding.table;

	return new BelongsToManyRelationQuery(
		owner,
		relatedClass,
		belongsToMany({
			name: relatedTable.name,
			pivotTable: pivotTable ?? pivotTableName(table.name, relatedTable.name),
			parentKey: table.primaryKey,
			relatedKey: relatedTable.primaryKey,
			foreignPivotKey: foreignPivotKey ?? runtimeColumn<Pivot>(foreignKeyFromTable(table.name)),
			relatedPivotKey:
				relatedPivotKey ?? runtimeColumn<Pivot>(foreignKeyFromTable(relatedTable.name)),
		}),
	);
}

function buildMorphMany<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	TRelated extends object,
	RelatedKey extends keyof TRelated & string,
	M extends Model<TRelated, RelatedKey>,
>(
	owner: Model<TEntity, PrimaryKey>,
	table: TableDefinition<TEntity, PrimaryKey>,
	related: RelatedRef<TRelated, RelatedKey, M>,
	morphName: string,
	typeKey?: keyof TRelated & string,
	idKey?: keyof TRelated & string,
	morphType?: string,
): MorphManyRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey> {
	const relatedClass = resolveRelated(owner, related);

	return new MorphManyRelationQuery(
		owner,
		relatedClass,
		morphMany({
			name: morphName,
			localKey: table.primaryKey,
			morphTypeKey: typeKey ?? runtimeColumn<TRelated>(`${morphName}_type`),
			morphIdKey: idKey ?? runtimeColumn<TRelated>(`${morphName}_id`),
			morphType: morphType ?? morphClassOf(owner),
		}),
	);
}

function buildMorphOne<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	TRelated extends object,
	RelatedKey extends keyof TRelated & string,
	M extends Model<TRelated, RelatedKey>,
>(
	owner: Model<TEntity, PrimaryKey>,
	table: TableDefinition<TEntity, PrimaryKey>,
	related: RelatedRef<TRelated, RelatedKey, M>,
	morphName: string,
	typeKey?: keyof TRelated & string,
	idKey?: keyof TRelated & string,
	morphType?: string,
): MorphOneRelationQuery<TEntity, PrimaryKey, TRelated, RelatedKey> {
	const relatedClass = resolveRelated(owner, related);

	return new MorphOneRelationQuery(
		owner,
		relatedClass,
		morphOne({
			name: morphName,
			localKey: table.primaryKey,
			morphTypeKey: typeKey ?? runtimeColumn<TRelated>(`${morphName}_type`),
			morphIdKey: idKey ?? runtimeColumn<TRelated>(`${morphName}_id`),
			morphType: morphType ?? morphClassOf(owner),
		}),
	);
}

/** A callable morph target is an authored class (a Model subclass) or a lazy thunk. */
function isMorphThunk(
	related: AnyModelClass | (() => AnyModelDefinition | AnyModelClass),
): related is () => AnyModelDefinition | AnyModelClass {
	return !(related.prototype instanceof Model);
}

function buildMorphTo<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	owner: Model<TEntity, PrimaryKey>,
	relatedByType: Record<
		string,
		AnyModelDefinition | AnyModelClass | string | (() => AnyModelDefinition | AnyModelClass)
	>,
	morphName: string,
	typeKey?: keyof TEntity & string,
	idKey?: keyof TEntity & string,
): MorphToRelationQuery<TEntity, PrimaryKey> {
	// Untyped callers could omit it and silently read `undefined_type` / `undefined_id`.
	if (typeof morphName !== 'string' || morphName.trim() === '') {
		throw new TypeError(`${owner.constructor.name}.morphTo() requires a morph name.`);
	}

	const resolvedMap: Record<
		string,
		RelatedModelClass<Record<string, unknown>, 'id'>
	> = Object.fromEntries(
		Object.entries(relatedByType).map(([type, related]) => [
			type,
			modelStatics(
				getBindingPorts(getModelBinding(owner)).model<
					Record<string, unknown>,
					'id',
					Model<Record<string, unknown>, 'id'>
				>(typeof related === 'function' && isMorphThunk(related) ? related() : related),
			),
		]),
	);

	return new MorphToRelationQuery(
		owner,
		resolvedMap,
		morphTo({
			name: morphName,
			morphTypeKey: typeKey ?? runtimeColumn<TEntity>(`${morphName}_type`),
			morphIdKey: idKey ?? runtimeColumn<TEntity>(`${morphName}_id`),
		}),
	);
}

export {
	buildBelongsTo,
	buildBelongsToMany,
	buildHasMany,
	buildHasManyThrough,
	buildHasOne,
	buildMorphMany,
	buildMorphOne,
	buildMorphTo,
};
