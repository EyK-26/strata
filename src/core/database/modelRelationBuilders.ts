import type { AnyModelDefinition } from '@getstrata/core/database/definitions';

import { getBindingPorts } from '#strata-orm-internal';

import { foreignKeyFromTable, pivotTableName } from './inflection.ts';
import { Model } from './model.ts';
import { getModelBinding } from './modelAccess.ts';
import type { AnyModelClass } from './modelAuthoring';
import { morphClassOf, resolveRelated } from './modelFacade.ts';
import type { RelatedRef } from './modelRelationTypes';
import type { RelatedModelClass } from './relationQuery.ts';
import {
	BelongsToManyRelationQuery,
	BelongsToRelationQuery,
	HasManyRelationQuery,
	HasManyThroughRelationQuery,
	HasOneRelationQuery,
	MorphManyRelationQuery,
	MorphOneRelationQuery,
	MorphToRelationQuery,
} from './relationQuery.ts';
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
 * overload signatures and passes its own table (read through the overridable `repository`).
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
	const relatedClass = resolveRelated(owner as never, related);

	return new HasManyRelationQuery(
		owner,
		relatedClass,
		hasMany({
			name: relatedClass.repository().getTable().name,
			localKey: localKey ?? table.primaryKey,
			foreignKey: foreignKey ?? (foreignKeyFromTable(table.name) as keyof TRelated & string),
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
	const relatedClass = resolveRelated(owner as never, related);

	return new HasOneRelationQuery(
		owner,
		relatedClass,
		hasOne({
			name: relatedClass.repository().getTable().name,
			localKey: localKey ?? table.primaryKey,
			foreignKey: foreignKey ?? (foreignKeyFromTable(table.name) as keyof TRelated & string),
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
	const relatedClass = resolveRelated(owner as never, related);

	const relatedTable = relatedClass.repository().getTable();

	return new BelongsToRelationQuery(
		owner,
		relatedClass,
		belongsTo({
			name: relatedTable.name,
			foreignKey: foreignKey ?? (foreignKeyFromTable(relatedTable.name) as keyof TEntity & string),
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
	const relatedClass = resolveRelated(owner as never, related);

	const throughClass = resolveRelated(owner as never, through);

	const throughTable = throughClass.repository().getTable();

	return new HasManyThroughRelationQuery(
		owner,
		relatedClass,
		hasManyThrough({
			name: relatedClass.repository().getTable().name,
			throughTable: throughTable.name,
			localKey: localKey ?? table.primaryKey,
			firstKey: firstKey ?? (foreignKeyFromTable(table.name) as string),
			secondLocalKey: (secondLocalKey ?? throughTable.primaryKey) as ThroughKey,
			secondKey: secondKey ?? (foreignKeyFromTable(throughTable.name) as keyof TRelated & string),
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
	const relatedClass = resolveRelated(owner as never, related);

	const relatedTable = relatedClass.repository().getTable();

	return new BelongsToManyRelationQuery(
		owner,
		relatedClass,
		belongsToMany({
			name: relatedTable.name,
			pivotTable: pivotTable ?? pivotTableName(table.name, relatedTable.name),
			parentKey: table.primaryKey,
			relatedKey: relatedTable.primaryKey,
			foreignPivotKey: foreignPivotKey ?? (foreignKeyFromTable(table.name) as keyof Pivot & string),
			relatedPivotKey:
				relatedPivotKey ?? (foreignKeyFromTable(relatedTable.name) as keyof Pivot & string),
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
	const relatedClass = resolveRelated(owner as never, related);

	return new MorphManyRelationQuery(
		owner,
		relatedClass,
		morphMany({
			name: morphName,
			localKey: table.primaryKey,
			morphTypeKey: typeKey ?? (`${morphName}_type` as keyof TRelated & string),
			morphIdKey: idKey ?? (`${morphName}_id` as keyof TRelated & string),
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
	const relatedClass = resolveRelated(owner as never, related);

	return new MorphOneRelationQuery(
		owner,
		relatedClass,
		morphOne({
			name: morphName,
			localKey: table.primaryKey,
			morphTypeKey: typeKey ?? (`${morphName}_type` as keyof TRelated & string),
			morphIdKey: idKey ?? (`${morphName}_id` as keyof TRelated & string),
			morphType: morphType ?? morphClassOf(owner),
		}),
	);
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

	const resolvedMap = Object.fromEntries(
		Object.entries(relatedByType).map(([type, related]) => [
			type,
			getBindingPorts(getModelBinding(owner)).model(
				(typeof related === 'function' && !(related.prototype instanceof Model)
					? related()
					: related) as never,
			),
		]),
	) as Record<string, RelatedModelClass<Record<string, unknown>, 'id'>>;

	return new MorphToRelationQuery(
		owner,
		resolvedMap,
		morphTo({
			name: morphName,
			morphTypeKey: typeKey ?? (`${morphName}_type` as keyof TEntity & string),
			morphIdKey: idKey ?? (`${morphName}_id` as keyof TEntity & string),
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
