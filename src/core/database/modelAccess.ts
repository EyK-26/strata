import type { ModelBinding, ModelState } from './definitions';
import type { Model } from './model.ts';
import type { LoadedAttributes } from './modelAttributes.ts';

/** Private-field accessors that Model's static initializer installs exactly once. */
interface ModelAccess {
	isModel(value: unknown): boolean;
	isSubclass(type: { readonly prototype: unknown }): boolean;
	prototype(): object;
	binding<R extends object, K extends keyof R & string>(entity: Model<R, K>): ModelBinding<R, K>;
	follow<R extends object, K extends keyof R & string>(entity: Model<R, K>): ModelBinding<R, K>;
	hold<R extends object, K extends keyof R & string>(entity: Model<R, K>): void;
	state<R extends object, K extends keyof R & string>(entity: Model<R, K>): ModelState<R>;
	relations<R extends object, K extends keyof R & string>(
		entity: Model<R, K>,
	): Readonly<Record<string, unknown>>;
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
	saveStored<R extends object, K extends keyof R & string>(
		entity: Model<R, K>,
		values: LoadedAttributes,
	): Promise<Model<R, K> | null>;
}

/**
 * Per-call view of one model's private state, handed by Model to the free functions that
 * implement its persistence, serialisation and eager loading.
 */
interface ModelPort<TEntity extends object, PrimaryKey extends keyof TEntity & string> {
	readonly binding: ModelBinding<TEntity, PrimaryKey>;
	/** The protected `attributes` getter, so subclass overrides still apply. */
	attributes(): TEntity;
	exists(): boolean;
	markDeleted(): void;
	original(): Partial<TEntity>;
	accept(record: TEntity, columns?: readonly string[]): void;
	/** The live loaded-relations record. */
	relations(): Record<string, unknown>;
}

let access: ModelAccess;

function installModelAccess(installed: ModelAccess): void {
	access = installed;
}

/**
 * Whether `value` is a model record; the row types are the caller's claim, as with `instanceof`.
 * No record exists before model.ts has loaded.
 */
function isModel<
	R extends object = Record<string, unknown>,
	K extends keyof R & string = keyof R & string,
>(value: unknown): value is Model<R, K> {
	return access?.isModel(value) === true;
}

/** What every record inherits from: a name found on it is Model's own, not a relation. */
function modelPrototype(): object {
	return access.prototype();
}

/** Whether `type` is a subclass of Model, as opposed to a thunk that returns one. */
function isModelSubclass(type: { readonly prototype: unknown }): boolean {
	return access?.isSubclass(type) === true;
}

function getModelBinding<R extends object, K extends keyof R & string>(
	entity: Model<R, K>,
): ModelBinding<R, K> {
	return access.binding(entity);
}

/** The binding an operation on this record uses; see `recordBinding`. */
function followModel<R extends object, K extends keyof R & string>(
	entity: Model<R, K>,
): ModelBinding<R, K> {
	return access.follow(entity);
}

/** Before rows are loaded through a record: it stays with their workspace. */
function holdModel<R extends object, K extends keyof R & string>(entity: Model<R, K>): void {
	access.hold(entity);
}

function inspectModelState<R extends object, K extends keyof R & string>(
	entity: Model<R, K>,
): ModelState<R> {
	return access.state(entity);
}

function loadedRelations<R extends object, K extends keyof R & string>(
	entity: Model<R, K>,
): Readonly<Record<string, unknown>> {
	return access.relations(entity);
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

/** Save these values of a stored record, whatever is fillable. Null when its row is gone. */
function saveStoredModel<R extends object, K extends keyof R & string>(
	entity: Model<R, K>,
	values: LoadedAttributes,
): Promise<Model<R, K> | null> {
	return access.saveStored(entity, values);
}

export type { ModelPort };
export {
	acceptModelRecord,
	acceptRelationRecord,
	followModel,
	getModelBinding,
	holdModel,
	inspectModelState,
	installModelAccess,
	isModel,
	isModelSubclass,
	modelPrototype,
	loadedRelations,
	saveRelatedModel,
	saveStoredModel,
};
