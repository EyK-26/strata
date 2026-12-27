import type { ExecutionContext } from '../contracts/application';
import type { ExecutionPersistence } from '../contracts/persistence';
import { type AnyServiceToken, assertServiceToken, type ServiceToken } from '../contracts/token';
import type { CursorPaginatedResult, KeysetCursor, KeysetOptions } from '../pagination/index';

import { array, fields, snapshotTable, text } from './definitionSnapshot';
import type { Model } from './model';
import type { ModelCasts } from './modelAttributes';
import type {
	AnyModelClass,
	AuthoredModelClass,
	ClassModelKey,
	ClassModelRow,
} from './modelAuthoring';
import type { ModelQuery } from './modelQuery';
import type { ModelRelationFor, ModelRelationInput, ModelRelationName } from './modelRelationTypes';
import type { DatabaseSession } from './session';
import type { TableDefinition } from './table';
import type { AfterCommitBatch, TransactionSession } from './transactionSession';
import type {
	ModelMatch,
	ModelWhere,
	ModelWriteValues,
	NumericAggregateValue,
	ScalarAggregateValue,
} from './types';

declare const modelType: unique symbol;
declare const modelIdentityType: unique symbol;
type Session = DatabaseSession | TransactionSession;

interface TableBinding<R extends object, K extends keyof R & string> {
	readonly session: Session;
	readonly table: TableDefinition<R, K>;
	readonly run: <V>(work: () => V | Promise<V>) => Promise<V>;
}

interface ModelBinding<R extends object, K extends keyof R & string> extends TableBinding<R, K> {
	readonly definition: ModelIdentity<R, K>;
}

interface ModelIdentity<R extends object, K extends keyof R & string> {
	readonly [modelIdentityType]: (value: [R, K]) => [R, K];
	readonly name: string;
}

interface ModelState<R extends object> {
	readonly attributes: Partial<R>;
	readonly original: Partial<R>;
	readonly exists: boolean;
	readonly hidden: readonly string[];
	readonly visible: readonly string[] | undefined;
	readonly revealed?: readonly string[];
	readonly appends: readonly string[];
}

interface ModelAttributeOptions<R extends object> {
	readonly fillable?: readonly (keyof R & string)[];
	readonly guarded?: readonly (keyof R & string)[] | true;
	readonly casts?: ModelCasts;
	readonly timestamps?: boolean;
	readonly hidden?: readonly string[];
	readonly visible?: readonly string[];
	readonly appends?: readonly string[];
}

/** The moments of a record's life an observer can watch. */
export const MODEL_EVENTS = [
	'creating',
	'created',
	'updating',
	'updated',
	'saving',
	'saved',
	'deleting',
	'deleted',
	'forceDeleting',
	'forceDeleted',
	'restoring',
	'restored',
] as const;

type ModelObserver<M> = Partial<Record<(typeof MODEL_EVENTS)[number], (model: M) => unknown>>;

type MutationAction = 'created' | 'updated' | 'deleted' | 'restored' | 'force-deleted';

/** Every mutation whose listeners receive the full written row. */
type RowMutationAction = Exclude<MutationAction, 'force-deleted'>;

/**
 * What force-deleted listeners receive: the record is gone and is not re-read, so only its
 * primary key value is published, always under `id` whatever the key column is named.
 */
type ForceDeletedRow<R extends object, K extends keyof R & string> = Readonly<{ id: R[K] }>;

/** The row a listener for action `A` receives. */
type MutationRow<
	R extends object,
	K extends keyof R & string,
	A extends MutationAction,
> = A extends 'force-deleted' ? ForceDeletedRow<R, K> : Readonly<R>;

type ModelPublication<
	R extends object,
	K extends keyof R & string,
	A extends MutationAction = RowMutationAction,
> = Readonly<{
	session: TransactionSession;
	definition: AnyModelDefinition & { readonly table: TableDefinition<R, K> };
	action: A;
	row: MutationRow<R, K, A>;
}>;

type TransactionalModelListener<
	R extends object,
	K extends keyof R & string,
	A extends MutationAction = RowMutationAction,
> = (publication: ModelPublication<R, K, A>) => void | Promise<void>;

type AfterCommitModelContext = Readonly<ExecutionPersistence & { execution: ExecutionContext }>;

type AfterCommitModelListener<R extends object> = (
	row: Readonly<R>,
	context: AfterCommitModelContext,
) => void | Promise<void>;

type AfterCommitModelScheduler = (
	work: () => void | Promise<void>,
	batch?: AfterCommitBatch,
) => void | Promise<void>;

/**
 * Prepares post-commit work without requiring an explicit transaction for the write.
 * Registration runs during publication; only work passed to schedule runs after commit.
 * Batch metadata is honored by a transaction journal, and collected immediately otherwise.
 */
interface AfterCommitModelRegistration<R extends object> {
	/** Called with the change; `context` is read by the scheduled work, after the commit. */
	register(
		row: Readonly<R>,
		schedule: AfterCommitModelScheduler,
		context: () => AfterCommitModelContext,
	): void | Promise<void>;
	/** Opt in only when the affected count is sufficient without individual records. */
	registerBulk?(affected: number, schedule: AfterCommitModelScheduler): void | Promise<void>;
}

interface ModelEffect {
	readonly action: MutationAction;
	readonly transactional?: AnyServiceToken;
	readonly afterCommit?: AnyServiceToken;
}

const effectsBrand: unique symbol = Symbol('database.model.effects');

interface ModelEffectsDeclaration {
	readonly model: AnyModelClass;
	readonly effects: readonly ModelEffect[];
	/** Services holding a `ModelObserver` of this model. */
	readonly observers?: readonly AnyServiceToken[];
	readonly [effectsBrand]: object;
}

type TypedModelEffect<R extends object, K extends keyof R & string> =
	| Readonly<{
			action: RowMutationAction;
			transactional?: ServiceToken<TransactionalModelListener<R, K>>;
			afterCommit?:
				ServiceToken<AfterCommitModelListener<R>> | ServiceToken<AfterCommitModelRegistration<R>>;
	  }>
	| Readonly<{
			action: 'force-deleted';
			transactional?: ServiceToken<TransactionalModelListener<R, K, 'force-deleted'>>;
			afterCommit?:
				| ServiceToken<AfterCommitModelListener<ForceDeletedRow<R, K>>>
				| ServiceToken<AfterCommitModelRegistration<ForceDeletedRow<R, K>>>;
	  }>;

interface PhysicalTable {
	readonly name: string;
	readonly primaryKey: string;
	readonly columns: readonly string[];
	readonly defaultOrderBy?: unknown;
	readonly softDeletes?: unknown;
	readonly encrypted?: import('./encryptedColumns').EncryptedColumns;
}

interface AnyModelDefinition extends Omit<
	ModelIdentity<Record<string, unknown>, string>,
	typeof modelIdentityType
> {
	readonly table: PhysicalTable;
	readonly attributes: Readonly<{
		fillable?: readonly string[];
		guarded?: readonly string[] | true;
		casts?: ModelCasts;
		timestamps?: boolean;
		hidden?: readonly string[];
		visible?: readonly string[];
		appends?: readonly string[];
	}>;
	/** The class the records are built from. */
	readonly model: AuthoredModelClass<
		Record<string, unknown>,
		string,
		Model<Record<string, unknown>, string>
	>;
}

type ModelDefinition<R extends object, K extends keyof R & string, M extends Model<R, K>> = Omit<
	AnyModelDefinition,
	'table' | 'attributes'
> & {
	readonly table: TableDefinition<R, K>;
	readonly attributes: ModelAttributeOptions<R>;
	readonly [modelType]: (value: [R, K, M]) => [R, K, M];
	readonly [modelIdentityType]: (value: [R, K]) => [R, K];
};

interface BoundModel<R extends object, K extends keyof R & string, M extends Model<R, K>> {
	readonly definition: ModelDefinition<R, K, M>;
	readonly name: string;

	query(): ModelQuery<M>;
	newRecord(values: Partial<R>): M;
	hydrate(values: R, exists?: boolean): M;
	bind(source: NoInfer<M>): M;

	newFromRecord(record: ModelWriteValues<R>, exists: false): M;
	newFromRecord(record: R, exists?: boolean): M;
	/** Trusted SQL/driver/partial-record hydration; the caller owns completeness. */
	newFromTrustedRecord(record: object, exists?: boolean): M;

	create(values: ModelWriteValues<R>, forced?: ModelWriteValues<R>): Promise<M>;
	insertMany(values: readonly ModelWriteValues<R>[]): Promise<number>;
	find(id: R[K]): Promise<M | null>;
	findOrFail(id: R[K], errorFactory?: (id: unknown) => Error): Promise<M>;
	all(): Promise<M[]>;
	where(where: ModelWhere<R>): ModelQuery<M>;
	firstWhere(where: ModelWhere<R>): Promise<M | null>;
	firstOrNew(match: ModelMatch<R>, values?: ModelWriteValues<R>): Promise<M>;
	firstOrCreate(match: ModelMatch<R>, values?: ModelWriteValues<R>): Promise<M>;
	updateOrCreate(match: ModelMatch<R>, values?: ModelWriteValues<R>): Promise<M>;

	with(...relations: ModelRelationInput<M>[]): ModelQuery<M>;
	withTrashed(): ModelQuery<M>;
	onlyTrashed(): ModelQuery<M>;
	whereHas<Name extends ModelRelationName<M>>(
		name: Name,
		constrain?: (query: ModelRelationFor<M, Name>) => void,
	): ModelQuery<M>;
	has(name: ModelRelationName<M>): ModelQuery<M>;
	doesntHave(name: ModelRelationName<M>): ModelQuery<M>;
	whereDoesntHave<Name extends ModelRelationName<M>>(
		name: Name,
		constrain?: (query: ModelRelationFor<M, Name>) => void,
	): ModelQuery<M>;

	count(): Promise<number>;
	pluck(column: string): Promise<unknown[]>;
	pluck(column: string, keyBy: string): Promise<Map<unknown, unknown>>;
	value(column: string): Promise<unknown>;
	sum(column: keyof R & string): Promise<NumericAggregateValue>;
	avg(column: keyof R & string): Promise<NumericAggregateValue | null>;
	min(column: keyof R & string): Promise<ScalarAggregateValue | null>;
	max(column: keyof R & string): Promise<ScalarAggregateValue | null>;
	// The established callback contract accepts Promise<void> and optional false to stop.
	// biome-ignore lint/suspicious/noConfusingVoidType: Existing asynchronous callback contract.
	chunk(count: number, callback: (models: M[]) => Promise<boolean | void>): Promise<void>;
	keysetPaginate(options: KeysetOptions<R>): Promise<CursorPaginatedResult<M, KeysetCursor>>;
	cursorPaginate(options: { perPage: number; cursor?: unknown }): Promise<CursorPaginatedResult<M>>;
}

function modelDefinition<R extends object, K extends keyof R & string, M extends Model<R, K>>(s: {
	name: string;
	table: TableDefinition<R, K>;
	attributes: ModelAttributeOptions<R>;
	model: AnyModelDefinition['model'];
}): ModelDefinition<R, K, M> {
	text(s.name);

	const attrs = fields(s.attributes);

	for (const key of ['fillable', 'guarded', 'hidden', 'visible', 'appends']) {
		if (
			attrs[key] !== undefined &&
			!(key === 'guarded' && attrs[key] === true) &&
			!Array.isArray(attrs[key])
		) {
			throw new TypeError('Invalid model metadata array.');
		}
	}

	if (attrs.timestamps !== undefined && typeof attrs.timestamps !== 'boolean') {
		throw new TypeError('Invalid timestamps metadata.');
	}

	for (const key of ['fillable', 'guarded', 'hidden', 'visible', 'appends']) {
		if (Array.isArray(attrs[key])) {
			const values = array(attrs[key]);

			for (const value of values) {
				text(value);
			}

			attrs[key] = Object.freeze(values);
		}
	}

	if (attrs.casts) {
		const casts = fields(attrs.casts);

		if (
			Object.values(casts).some(
				(value) =>
					typeof value !== 'string' ||
					![
						'date',
						'datetime',
						'json',
						'json-text',
						'bool',
						'boolean',
						'integer',
						'int',
						'hashed',
					].includes(value),
			)
		) {
			throw new TypeError('Invalid model cast.');
		}

		attrs.casts = Object.freeze(casts);
	}

	const definition: Omit<ModelDefinition<R, K, M>, typeof modelType | typeof modelIdentityType> = {
		name: s.name,
		table: snapshotTable(s.table),
		attributes: Object.freeze(attrs),
		model: s.model,
	};

	// The two omitted members are type-only: the literal has every runtime member.
	return Object.freeze(definition) as ModelDefinition<R, K, M>;
}

export type {
	AfterCommitModelContext,
	AfterCommitModelListener,
	AfterCommitModelRegistration,
	AfterCommitModelScheduler,
	AnyModelDefinition,
	BoundModel,
	ForceDeletedRow,
	ModelAttributeOptions,
	ModelBinding,
	ModelDefinition,
	ModelIdentity,
	ModelObserver,
	ModelState,
	MutationAction,
	TableBinding,
	ModelEffect,
	ModelPublication,
	MutationRow,
	RowMutationAction,
	TransactionalModelListener,
};
export { modelDefinition };

function snapshotEffects(effects: readonly ModelEffect[]): readonly ModelEffect[] {
	return Object.freeze(
		array(effects).map((effect) => {
			fields(effect);

			if (!['created', 'updated', 'deleted', 'restored', 'force-deleted'].includes(effect.action)) {
				throw new TypeError('Invalid model effect action.');
			}

			if (effect.transactional) {
				assertServiceToken(effect.transactional);
			}

			if (effect.afterCommit) {
				assertServiceToken(effect.afterCommit);
			}

			return Object.freeze({ ...effect });
		}),
	);
}

/** Freezes and self-brands an effects declaration, exactly as the assertion below expects. */
function brandEffects<D extends Omit<ModelEffectsDeclaration, typeof effectsBrand>>(
	body: D,
): D & ModelEffectsDeclaration {
	// The placeholder is replaced below by a non-enumerable, read-only self-reference.
	const declaration = { ...body, [effectsBrand]: body };

	Object.defineProperty(declaration, effectsBrand, {
		value: declaration,
		enumerable: false,
		writable: false,
		configurable: false,
	});

	return Object.freeze(declaration);
}

function assertModelEffectsDeclaration(value: unknown): asserts value is ModelEffectsDeclaration {
	if (
		!value ||
		typeof value !== 'object' ||
		!Object.isFrozen(value) ||
		Object.getOwnPropertyDescriptor(value, effectsBrand)?.value !== value
	) {
		throw new TypeError('Expected original model effects declaration.');
	}
}

/** The declaration that attaches an observer service to a model. */
function modelObserverEffects(
	model: AnyModelClass,
	observer: AnyServiceToken,
): ModelEffectsDeclaration {
	return brandEffects({
		model,
		effects: Object.freeze([]),
		observers: Object.freeze([observer]),
	});
}

export type { ModelEffectsDeclaration, TypedModelEffect };
export { assertModelEffectsDeclaration, modelEffects, modelObserverEffects };

function modelEffects<C extends AnyModelClass>(
	model: C,
	effects: readonly TypedModelEffect<ClassModelRow<C>, ClassModelKey<C>>[],
): ModelEffectsDeclaration {
	return brandEffects({ model, effects: snapshotEffects(effects) });
}
