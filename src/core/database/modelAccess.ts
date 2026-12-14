import type { ModelBinding, ModelState } from '@getstrata/core/database/definitions';

import type BaseRepository from './baseRepository.ts';
import type { Model } from './model.ts';
import type { LoadedAttributes } from './modelAttributes.ts';

/** Private-field accessors that Model's static initializer installs exactly once. */
interface ModelAccess {
	binding<R extends object, K extends keyof R & string>(
		entity: Model<R, K>,
	): ModelBinding<R, K, BaseRepository<R, K>>;
	state<R extends object, K extends keyof R & string>(entity: Model<R, K>): ModelState<R>;
	accept<R extends object, K extends keyof R & string>(entity: Model<R, K>, record: R): void;
	acceptRelation<R extends object, K extends keyof R & string>(
		entity: Model<R, K>,
		record: R,
		foreignKey: keyof R & string,
	): void;
	saveRelated<R extends object, K extends keyof R & string>(
		entity: Model<R, K>,
		forced: LoadedAttributes,
	): Promise<Model<R, K>>;
}

/**
 * Per-call view of one model's private state, handed by Model to the free functions that
 * implement its persistence, serialisation and eager loading.
 */
interface ModelPort<TEntity extends object, PrimaryKey extends keyof TEntity & string> {
	readonly binding: ModelBinding<TEntity, PrimaryKey, BaseRepository<TEntity, PrimaryKey>>;
	/** The private attribute record itself, bypassing the overridable `attributes` getter. */
	ownAttributes(): TEntity;
	/** The protected `attributes` getter, so subclass overrides still apply. */
	attributes(): TEntity;
	/** The protected `repository` getter, so subclass overrides still apply. */
	repository(): BaseRepository<TEntity, PrimaryKey>;
	exists(): boolean;
	markDeleted(): void;
	original(): Partial<TEntity>;
	accept(record: TEntity): void;
	/** The live loaded-relations record. */
	relations(): Record<string, unknown>;
}

let access: ModelAccess;

function installModelAccess(installed: ModelAccess): void {
	access = installed;
}

function getModelBinding<R extends object, K extends keyof R & string>(
	entity: Model<R, K>,
): ModelBinding<R, K, BaseRepository<R, K>> {
	return access.binding(entity);
}

function inspectModelState<R extends object, K extends keyof R & string>(
	entity: Model<R, K>,
): ModelState<R> {
	return access.state(entity);
}

function acceptModelRecord<R extends object, K extends keyof R & string>(
	entity: Model<R, K>,
	record: R,
): void {
	access.accept(entity, record);
}

function acceptRelationRecord<R extends object, K extends keyof R & string>(
	entity: Model<R, K>,
	record: R,
	foreignKey: keyof R & string,
): void {
	access.acceptRelation(entity, record, foreignKey);
}

function saveRelatedModel<R extends object, K extends keyof R & string>(
	entity: Model<R, K>,
	forced: LoadedAttributes,
): Promise<Model<R, K>> {
	return access.saveRelated(entity, forced);
}

export type { ModelPort };
export {
	acceptModelRecord,
	acceptRelationRecord,
	getModelBinding,
	inspectModelState,
	installModelAccess,
	saveRelatedModel,
};
