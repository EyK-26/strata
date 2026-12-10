import type { ModelBinding, ModelState } from '@getstrata/core/database/definitions';

import type BaseRepository from './baseRepository.ts';
import type { Model } from './model.ts';
import type { LoadedAttributes } from './modelAttributes.ts';
import type { AnyModel } from './modelQuery.ts';

/** Private-field accessors that Model's static initializer installs exactly once. */
interface ModelAccess {
	binding<R extends object, K extends keyof R & string>(
		entity: Model<R, K>,
	): ModelBinding<R, K, BaseRepository<R, K>>;
	state(entity: Model<object, never>): ModelState<object>;
	accept(entity: Model<object, never>, record: object): void;
	saveRelated(entity: AnyModel, forced: LoadedAttributes): Promise<AnyModel>;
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
	original(): LoadedAttributes;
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

function inspectModelState(entity: Model<object, never>): ModelState<object> {
	return access.state(entity);
}

function acceptModelRecord(entity: Model<object, never>, record: object): void {
	access.accept(entity, record);
}

function saveRelatedModel(entity: AnyModel, forced: LoadedAttributes): Promise<AnyModel> {
	return access.saveRelated(entity, forced);
}

export type { ModelPort };
export {
	acceptModelRecord,
	getModelBinding,
	inspectModelState,
	installModelAccess,
	saveRelatedModel,
};
