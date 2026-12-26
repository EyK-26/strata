import type { ExecutionContext } from '../contracts/application';
import type { ExecutionPersistence } from '../contracts/persistence';
import type { DependencyValues, NonPromisePayload } from '../contracts/services';
import { type AnyServiceToken, assertServiceToken, type ServiceToken } from '../contracts/token';
import type { CursorPaginatedResult, KeysetCursor, KeysetOptions } from '../pagination/index';

import { array, fields, snapshotTable, text } from './definitionSnapshot';
import type { DatabaseCapabilities } from './driverPorts';
import type { Model } from './model';
import type { ModelCasts } from './modelAttributes';
import type { AnyModelClass, ClassModelKey, ClassModelRow } from './modelAuthoring';
import type {
	ModelQuery,
	ModelRelationFor,
	ModelRelationInput,
	ModelRelationName,
} from './modelQuery';
import type { DatabaseSession } from './session';
import type { SqlDialect } from './sqlDialects';
import type { TableDefinition } from './table';
import type { TableQuery } from './tableQuery';
import type { AfterCommitBatch, TransactionSession } from './transactionSession';
import type { ModelMatch, ModelWhere, ModelWriteValues } from './types';

const definitionBrand: unique symbol = Symbol('database.definition');

declare const modelType: unique symbol;
declare const modelIdentityType: unique symbol;
type Session = DatabaseSession | TransactionSession;

interface TableBinding<R extends object, K extends keyof R & string> {
	readonly session: Session;
	readonly table: TableDefinition<R, K>;
	readonly dialect: SqlDialect;
	readonly capabilities: DatabaseCapabilities;
	readonly run: <V>(work: () => V | Promise<V>) => Promise<V>;
}

interface ModelBinding<R extends object, K extends keyof R & string> extends TableBinding<R, K> {
	readonly definition: ModelIdentity<R, K>;
}

interface ModelIdentity<R extends object, K extends keyof R & string> {
	readonly [modelIdentityType]: (value: [R, K]) => [R, K];
	readonly kind: 'model';
	readonly name: string;
	readonly [definitionBrand]: object;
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
	readonly dehydrate?: (
		values: Readonly<Partial<R>>,
		...dependencies: never[]
	) => Partial<R> | Promise<Partial<R>>;
}

/** The moments of a record's life an observer can watch. */
export const MODEL_EVENTS = [
	'retrieved',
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

type WriteOperation =
	'create' | 'upsert' | 'insertMany' | 'updateById' | 'updateWhere' | 'updateWhereReturning';

interface ModelHooks<R extends object, K extends keyof R & string> {
	readonly transformWrite?: (
		action: MutationAction,
		values: Readonly<Partial<R>>,
		binding: TableBinding<R, K>,
		operation: WriteOperation,
	) => Partial<R> | Promise<Partial<R>>;
	readonly hydrateRow?: (row: Readonly<R>, binding: TableBinding<R, K>) => R;
}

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
	readonly definition: AnyModelDefinition | AnyModelClass;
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
	readonly aliases: readonly string[];
	readonly table: PhysicalTable;
	readonly hooks?: unknown;
	readonly effects: readonly ModelEffect[];
	readonly dependencies: readonly AnyServiceToken[];
	readonly attributes: Readonly<{
		fillable?: readonly string[];
		guarded?: readonly string[] | true;
		casts?: ModelCasts;
		timestamps?: boolean;
		hidden?: readonly string[];
		visible?: readonly string[];
		appends?: readonly string[];
		dehydrate?: (...arguments_: never[]) => unknown;
	}>;
	readonly observers: readonly AnyServiceToken[];
	readonly scopes: readonly ((...args: never[]) => unknown)[];
	/**
	 * Erased call signature: the registry calls it with `(state, binding, source)` followed by
	 * the resolved values of `dependencies`, the argument list `defineModel` typed it with.
	 */
	readonly construct: (...args: never[]) => unknown;
}

type ModelDefinition<R extends object, K extends keyof R & string, M extends Model<R, K>> = Omit<
	AnyModelDefinition,
	'table' | 'attributes' | 'hooks'
> & {
	readonly table: TableDefinition<R, K>;
	readonly hooks?: ModelHooks<R, K>;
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
	// The established callback contract accepts Promise<void> and optional false to stop.
	// biome-ignore lint/suspicious/noConfusingVoidType: Existing asynchronous callback contract.
	chunk(count: number, callback: (models: M[]) => Promise<boolean | void>): Promise<void>;
	keysetPaginate(options: KeysetOptions<R>): Promise<CursorPaginatedResult<M, KeysetCursor>>;
	cursorPaginate(options: { perPage: number; cursor?: unknown }): Promise<CursorPaginatedResult<M>>;
}

/** Members that exist only at the type level, or are attached by {@link brand} itself. */
type PhantomDefinitionKeys = typeof definitionBrand | typeof modelType | typeof modelIdentityType;

/**
 * Freezes and self-brands a validated definition literal. The phantom members
 * (`[modelType]`, `[modelIdentityType]`) carry no runtime value and
 * `[definitionBrand]` is attached here, so this is the single place a literal that has every
 * other member of `D` becomes `D`.
 */
function brand<D extends object>(value: Omit<D, PhantomDefinitionKeys>): D {
	Object.defineProperty(value, definitionBrand, { value });

	return Object.freeze(value) as D;
}

function tokens(values: readonly AnyServiceToken[]): readonly AnyServiceToken[] {
	if (!Array.isArray(values)) {
		throw new TypeError('Dependencies must be a tuple.');
	}

	const copied = array(values);

	for (const token of copied) {
		assertServiceToken(token);
	}

	return Object.freeze(copied);
}

function defineModel<
	R extends object,
	K extends keyof R & string,
	M extends Model<R, K>,
	const D extends readonly AnyServiceToken[],
>(s: {
	name: string;
	aliases?: readonly string[];
	table: TableDefinition<R, K>;
	hooks?: ModelHooks<R, K>;
	effects?: readonly TypedModelEffect<R, K>[];
	dependencies: D;
	attributes: Omit<ModelAttributeOptions<R>, 'dehydrate'> & {
		readonly dehydrate?: (
			values: Readonly<Partial<R>>,
			...dependencies: DependencyValues<D>
		) => Partial<R> | Promise<Partial<R>>;
	};
	observers?: readonly ServiceToken<ModelObserver<M>>[];
	scopes?: readonly ((
		query: TableQuery<R, K>,
		...dependencies: DependencyValues<D>
	) => TableQuery<R, K>)[];
	construct: (
		state: ModelState<R>,
		binding: ModelBinding<R, K>,
		source: M | undefined,
		...dependencies: DependencyValues<D>
	) => M & NonPromisePayload<M>;
}): ModelDefinition<R, K, M> {
	fields(s);
	text(s.name);
	const hooks = s.hooks === undefined ? undefined : fields(s.hooks);

	if (
		hooks &&
		Object.entries(hooks).some(
			([key, value]) =>
				!['transformWrite', 'hydrateRow'].includes(key) || typeof value !== 'function',
		)
	) {
		throw new TypeError('Invalid model hook.');
	}

	if (typeof s.construct !== 'function') {
		throw new TypeError('Model requires a constructor.');
	}

	const attrs = fields(s.attributes);

	if (
		Object.keys(attrs).some(
			(key) =>
				![
					'fillable',
					'guarded',
					'casts',
					'timestamps',
					'hidden',
					'visible',
					'appends',
					'dehydrate',
				].includes(key),
		)
	) {
		throw new TypeError('Unknown model metadata.');
	}

	for (const key of ['fillable', 'guarded', 'hidden', 'visible', 'appends']) {
		if (
			attrs[key] !== undefined &&
			!(key === 'guarded' && attrs[key] === true) &&
			!Array.isArray(attrs[key])
		) {
			throw new TypeError('Invalid model metadata array.');
		}
	}

	if (attrs.dehydrate !== undefined && typeof attrs.dehydrate !== 'function') {
		throw new TypeError('Invalid model dehydration hook.');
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

	const aliases = array(s.aliases ?? []);

	for (const alias of aliases) {
		text(alias);
	}

	return brand<ModelDefinition<R, K, M>>({
		kind: 'model',
		name: s.name,
		aliases: Object.freeze(aliases),
		table: snapshotTable(s.table),
		effects: snapshotEffects(s.effects ?? []),
		...(hooks ? { hooks: Object.freeze(hooks) } : {}),
		dependencies: tokens(s.dependencies),
		attributes: Object.freeze(attrs),
		observers: Object.freeze([...new Set(tokens(s.observers ?? []))]),
		scopes: Object.freeze(
			array(s.scopes ?? []).map((scope) => {
				if (typeof scope !== 'function') {
					throw new TypeError('Scope must be a function.');
				}

				return scope;
			}),
		),
		// The registry builds the binding from table metadata and resolves exactly the values of
		// `dependencies`; the stored signature erases both to what the definition can track.
		construct: s.construct,
	});
}

function assertDefinition(value: unknown, kind: 'model'): asserts value is AnyModelDefinition {
	if (
		!value ||
		typeof value !== 'object' ||
		!Object.isFrozen(value) ||
		Object.getOwnPropertyDescriptor(value, definitionBrand)?.value !== value ||
		Object.getOwnPropertyDescriptor(value, 'kind')?.value !== kind
	) {
		throw new TypeError('Expected original database definition.');
	}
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
	WriteOperation,
	TableBinding,
	ModelEffect,
	ModelHooks,
	ModelPublication,
	MutationRow,
	RowMutationAction,
	TransactionalModelListener,
};
export { assertDefinition, defineModel };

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
		definition: model,
		effects: Object.freeze([]),
		observers: Object.freeze([observer]),
	});
}

export type { ModelEffectsDeclaration, TypedModelEffect };
export { assertModelEffectsDeclaration, modelEffects, modelObserverEffects };

function modelEffects<C extends AnyModelClass>(
	model: C,
	effects: readonly TypedModelEffect<ClassModelRow<C>, ClassModelKey<C>>[],
): ModelEffectsDeclaration;
function modelEffects<R extends object, K extends keyof R & string, M extends Model<R, K>>(
	model: ModelDefinition<R, K, M>,
	effects: readonly TypedModelEffect<NoInfer<R>, NoInfer<K>>[],
): ModelEffectsDeclaration;
function modelEffects(
	model: AnyModelDefinition | AnyModelClass,
	effects: readonly ModelEffect[],
): ModelEffectsDeclaration {
	if (typeof model !== 'function') {
		assertDefinition(model, 'model');
	}

	return brandEffects({ definition: model, effects: snapshotEffects(effects) });
}
