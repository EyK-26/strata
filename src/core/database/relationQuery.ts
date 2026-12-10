/**
 * Relation queries, one module per relation type under ./relations. This facade keeps the
 * historical import path stable for the ORM's own modules.
 */
export type {
	AnyRelationQuery,
	RelatedModelClass,
	RelatedRecord,
	RelationHost,
} from './relations/shared.ts';
export { asWhere, runtimeColumn } from './relations/shared.ts';
export { BelongsToRelationQuery } from './relations/belongsTo.ts';
export { BelongsToManyRelationQuery } from './relations/belongsToMany.ts';
export { HasManyRelationQuery } from './relations/hasMany.ts';
export { HasManyThroughRelationQuery } from './relations/hasManyThrough.ts';
export { HasOneRelationQuery } from './relations/hasOne.ts';
export { MorphManyRelationQuery } from './relations/morphMany.ts';
export { MorphOneRelationQuery } from './relations/morphOne.ts';
export { MorphToRelationQuery } from './relations/morphTo.ts';
