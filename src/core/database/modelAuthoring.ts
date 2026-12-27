import { snapshotTable } from './definitionSnapshot';
import type {
	AnyModelDefinition,
	ModelAttributeOptions,
	ModelBinding,
	ModelState,
} from './definitions';
import { modelDefinition } from './definitions';
import type { EncryptedColumn, EncryptedColumns } from './encryptedColumns';
import { Model } from './model';
import type { CastType } from './modelAttributes';
import { modelStatics } from './modelFacade';
import { currentModelSession, getBindingPorts } from './ormInternal';
import type { TableDefinition } from './table';

const fieldBrand: unique symbol = Symbol('database.model.field');

declare const modelClassType: unique symbol;
declare const fieldValueType: unique symbol;

type ModelFieldKind = 'number' | 'string';

/** The `field.*` constructor that declared an attribute. */
type ModelFieldType = ModelFieldKind | 'boolean' | 'timestamp' | 'date' | 'json' | 'binary';

/** What a class model's `fields` block says about one column. */
interface ModelColumn {
	readonly type: ModelFieldType;
	readonly nullable: boolean;
}

/** A typed SQL attribute declaration. Migrations still own the database schema. */
interface ModelField<T> {
	/** Runtime marker checked by {@link isModelField}; it carries no value. */
	readonly [fieldBrand]: undefined;
	/** Type-only: the attribute's value type. Never present at runtime. */
	readonly [fieldValueType]?: T;
	readonly cast?: CastType;
	readonly type: ModelFieldType;
	readonly isNullable: boolean;
	/** Set by {@link encrypted}: the column holds ciphertext. */
	readonly encrypted?: EncryptedColumn;
	nullable(): ModelField<T | null>;
}

function modelField<T>(
	type: ModelFieldType,
	options: { cast?: CastType; isNullable?: boolean; encrypted?: EncryptedColumn } = {},
): ModelField<T> {
	return Object.freeze({
		[fieldBrand]: undefined,
		type,
		isNullable: false,
		...options,
		nullable: () => modelField<T | null>(type, { ...options, isNullable: true }),
	});
}

/** `fieldBrand` is module-private, so only {@link modelField} builds frozen objects carrying it. */
function isModelField(value: unknown): value is ModelField<unknown> {
	return (
		typeof value === 'object' &&
		value !== null &&
		Object.isFrozen(value) &&
		Object.hasOwn(value, fieldBrand)
	);
}

const field = Object.freeze({
	string: () => modelField<string>('string'),
	number: () => modelField<number>('number'),
	boolean: () => modelField<boolean>('boolean'),
	nullable: <T>(value: ModelField<T>): ModelField<T | null> => value.nullable(),
	timestamp: () => modelField<Date>('timestamp', { cast: 'datetime' }),
	date: () => modelField<Date>('date', { cast: 'date' }),
	json: <T = unknown>() => modelField<T>('json', { cast: 'json' }),
	binary: () => modelField<Uint8Array>('binary'),
});

/**
 * A string column stored encrypted and read back as plaintext. `lookup` names a column that
 * holds a keyed hash of the value: equality filters, `unique` and `exists` rules use it. It
 * belongs to the field, so `fields` does not declare it.
 */
function encrypted(options: { readonly lookup?: string } = {}): ModelField<string> {
	const unknown = Object.keys(options).filter((key) => key !== 'lookup');

	if (unknown.length > 0) {
		throw new TypeError(`Unknown encrypted() option: ${unknown.join(', ')}.`);
	}

	return modelField<string>('string', {
		encrypted: Object.freeze(options.lookup === undefined ? {} : { lookup: options.lookup }),
	});
}

type ModelFields = Readonly<Record<string, ModelField<unknown>>>;

type InferModelFields<F extends ModelFields> = {
	-readonly [P in keyof F]: F[P] extends ModelField<infer T> ? T : never;
};

interface AuthoredModelClass<R extends object, K extends keyof R & string, M extends Model<R, K>> {
	new (state: ModelState<R>, binding: ModelBinding<R, K>): M;
	readonly prototype: M;
	readonly query: typeof Model.query;
	readonly where: typeof Model.where;
	readonly with: typeof Model.with;
	readonly find: typeof Model.find;
	readonly findOrFail: typeof Model.findOrFail;
	readonly create: typeof Model.create;
	readonly all: typeof Model.all;
	readonly count: typeof Model.count;
	readonly sum: typeof Model.sum;
	readonly avg: typeof Model.avg;
	readonly min: typeof Model.min;
	readonly max: typeof Model.max;
	readonly firstWhere: typeof Model.firstWhere;
	readonly firstOrNew: typeof Model.firstOrNew;
	readonly firstOrCreate: typeof Model.firstOrCreate;
	readonly updateOrCreate: typeof Model.updateOrCreate;
	readonly withCount: typeof Model.withCount;
	readonly whereHas: typeof Model.whereHas;
	readonly exists: typeof Model.exists;
	readonly insertMany: typeof Model.insertMany;
	readonly withTrashed: typeof Model.withTrashed;
	readonly onlyTrashed: typeof Model.onlyTrashed;
	readonly [modelClassType]: { readonly row: R; readonly key: K };
}

/** Erased registration identity; generic session overloads recover the concrete class. */
interface AnyModelClass {
	readonly prototype: object;
	readonly [modelClassType]: { readonly row: object; readonly key: string };
}

type ClassModelRow<C extends AnyModelClass> = C[typeof modelClassType]['row'];

type ClassModelKey<C extends AnyModelClass> = C[typeof modelClassType]['key'] &
	keyof ClassModelRow<C> &
	string;

type ClassModelInstance<C extends AnyModelClass> = C['prototype'] &
	Model<ClassModelRow<C>, ClassModelKey<C>>;

type ModelClassOptions<
	F extends ModelFields,
	K extends keyof F & string = 'id' & keyof F & string,
> = {
	table: string;
	fields: F;
	primaryKey?: K;
	name?: string;
	defaultOrderBy?: TableDefinition<InferModelFields<F>, K>['defaultOrderBy'];
	softDeletes?: TableDefinition<InferModelFields<F>, K>['softDeletes'];
} & ('id' extends keyof F ? unknown : { primaryKey: K });

interface ClassDeclaration {
	readonly table: TableDefinition<Record<string, unknown>, string>;
	readonly name?: string;
	readonly casts: Readonly<Record<string, CastType>>;
	readonly fields: Readonly<Record<string, ModelColumn>>;
	readonly secret: readonly string[];
}

const declarations = new WeakMap<object, ClassDeclaration>();

function ownRecord(input: unknown): Record<string, unknown> {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new TypeError('Model metadata must be a plain record.');
	}

	const prototype = Object.getPrototypeOf(input);

	if (prototype !== Object.prototype && prototype !== null) {
		throw new TypeError('Model metadata must be a plain record.');
	}

	const result: Record<string, unknown> = Object.create(null);

	for (const key of Reflect.ownKeys(input)) {
		const descriptor = Object.getOwnPropertyDescriptor(input, key);

		if (typeof key !== 'string' || !descriptor || !('value' in descriptor)) {
			throw new TypeError('Model metadata accessors are unsupported.');
		}

		result[key] = descriptor.value;
	}

	return result;
}

function declareModel<F extends ModelFields, K extends keyof F & string>(
	options: ModelClassOptions<F, K>,
	/** Columns that no subclass can make visible in serialized output by leaving them out. */
	secret: readonly string[],
): AuthoredModelClass<InferModelFields<F>, K, Model<InferModelFields<F>, K>> {
	const values = ownRecord(options);

	if (
		Object.keys(values).some(
			(key) =>
				!['table', 'fields', 'primaryKey', 'name', 'defaultOrderBy', 'softDeletes'].includes(key),
		)
	) {
		throw new TypeError('Unknown class model option.');
	}

	if (typeof values.table !== 'string' || !values.table.trim()) {
		throw new TypeError('Model table must be a nonempty string.');
	}

	const fields = ownRecord(values.fields);

	const columns = Object.keys(fields);

	const casts: Record<string, CastType> = Object.create(null);

	const declared: Record<string, ModelColumn> = Object.create(null);

	const sealed: Record<string, EncryptedColumn> = {};

	for (const [name, value] of Object.entries(fields)) {
		if (!name || !isModelField(value)) {
			throw new TypeError('Expected a typed model field.');
		}

		const cast = value.cast;

		if (cast) {
			casts[name] = cast;
		}

		declared[name] = Object.freeze({ type: value.type, nullable: value.isNullable });

		if (value.encrypted) {
			sealed[name] = value.encrypted;
		}
	}

	for (const [name, { lookup }] of Object.entries(sealed)) {
		if (lookup !== undefined && !columns.includes(lookup)) {
			columns.push(lookup);
			declared[lookup] = Object.freeze({
				type: 'string',
				nullable: declared[name]?.nullable ?? false,
			});
		}
	}

	const primaryKey = values.primaryKey ?? 'id';

	if (typeof primaryKey !== 'string' || !columns.includes(primaryKey)) {
		throw new TypeError('Model primary key must be a declared field.');
	}

	const table = snapshotTable({
		name: values.table,
		primaryKey,
		columns,
		notNull: columns.filter((column) => !declared[column]?.nullable),
		defaultOrderBy: values.defaultOrderBy,
		softDeletes: values.softDeletes,
		...(Object.keys(sealed).length > 0 ? { encrypted: sealed } : {}),
	} as TableDefinition<Record<string, unknown>, string>);

	const name = values.name;

	if (name !== undefined && (typeof name !== 'string' || !name.trim())) {
		throw new TypeError('Model name must be a nonempty string.');
	}

	class AuthoredModel extends Model<InferModelFields<F>, K> {}

	declarations.set(
		AuthoredModel,
		Object.freeze({
			table,
			...(name === undefined ? {} : { name }),
			casts: Object.freeze(casts),
			fields: Object.freeze(declared),
			secret,
		}),
	);

	// `[modelClassType]` is a type-only brand; the class has every runtime member of the view.
	return AuthoredModel as AuthoredModelClass<InferModelFields<F>, K, Model<InferModelFields<F>, K>>;
}

function defineModel<F extends ModelFields, K extends keyof F & string = 'id' & keyof F & string>(
	options: ModelClassOptions<F, K>,
): AuthoredModelClass<InferModelFields<F>, K, Model<InferModelFields<F>, K>> {
	return declareModel(options, []);
}

function declarationFor(value: unknown): ClassDeclaration | undefined {
	if (typeof value !== 'function') {
		return undefined;
	}

	for (
		let current: object | null = value;
		typeof current === 'function';
		current = Object.getPrototypeOf(current)
	) {
		const declaration = declarations.get(current);

		if (declaration) {
			return declaration;
		}
	}

	return undefined;
}

function isModelClass(value: unknown): value is AnyModelClass {
	return declarationFor(value) !== undefined;
}

type ErasedModelClass = AuthoredModelClass<
	Record<string, unknown>,
	string,
	Model<Record<string, unknown>, string>
>;

/** A declaration is only recorded for classes {@link defineModel} built, and their subclasses. */
function isAuthoredModelClass(value: unknown): value is ErasedModelClass {
	return declarationFor(value) !== undefined;
}

function staticValue(model: object, key: string): unknown {
	for (
		let current: object | null = model;
		typeof current === 'function';
		current = Object.getPrototypeOf(current)
	) {
		const descriptor = Object.getOwnPropertyDescriptor(current, key);

		if (descriptor) {
			if (!('value' in descriptor)) {
				throw new TypeError('Model metadata accessors are unsupported.');
			}

			return descriptor.value;
		}
	}

	return undefined;
}

/**
 * The class's own `name`, read without running accessors. A non-string name is rejected with the
 * error {@link modelDefinition} raises for any unusable definition name.
 */
function staticName(model: object): string {
	const name = staticValue(model, 'name');

	if (typeof name !== 'string') {
		throw new TypeError('Definition name must be nonempty.');
	}

	return name;
}

/** Called once per registry snapshot, never during session lookup or relation resolution. */
function createModelDefinition(model: AnyModelClass): AnyModelDefinition {
	const declaration = declarationFor(model);

	if (!declaration || !isAuthoredModelClass(model)) {
		throw new TypeError('Expected an authored model class.');
	}

	const name = declaration.name ?? staticName(model);

	const attributes: Record<string, unknown> = { timestamps: true, casts: declaration.casts };

	for (const key of [
		'fillable',
		'guarded',
		'casts',
		'timestamps',
		'hidden',
		'visible',
		'appends',
	]) {
		const value = staticValue(model, `$${key}`);

		if (value !== undefined) {
			attributes[key] = key === 'casts' ? { ...declaration.casts, ...ownRecord(value) } : value;
		}
	}

	// A lookup hash is no more for a response than the columns of `secret`.
	const secret = [
		...declaration.secret,
		...Object.values(declaration.table.encrypted ?? {}).flatMap(({ lookup }) => lookup ?? []),
	];

	if (secret.length > 0) {
		const hidden = Array.isArray(attributes.hidden) ? attributes.hidden : [];

		attributes.hidden = Object.freeze([...new Set([...secret, ...hidden])]);
	}

	return modelDefinition({
		name,
		table: declaration.table,
		attributes: attributes as ModelAttributeOptions<Record<string, unknown>>,
		model,
	});
}

/** Immutable table declaration for bootstrap integrations; performs no database work. */
function modelTable<C extends AnyModelClass>(
	model: C,
): Readonly<TableDefinition<ClassModelRow<C>, ClassModelKey<C>>> {
	const declaration = declarationFor(model);

	if (!declaration) {
		throw new TypeError('Expected an authored model class.');
	}

	return declaration.table as Readonly<TableDefinition<ClassModelRow<C>, ClassModelKey<C>>>;
}

/** The `encrypted()` fields of a model class, if it is one. */
function modelEncryptedColumns(model: AnyModelClass): EncryptedColumns | undefined {
	return declarationFor(model)?.table.encrypted;
}

/** The declared columns of a class model, for tools that compare them with the database. */
function modelColumns(model: AnyModelClass): Readonly<Record<string, ModelColumn>> {
	const declaration = declarationFor(model);

	if (!declaration) {
		throw new TypeError('Expected an authored model class.');
	}

	return declaration.fields;
}

/** Read the declared scalar kind for scaffolding. No database or application is needed. */
function modelFieldKind(model: AnyModelClass, column: string): ModelFieldKind | undefined {
	const type = declarationFor(model)?.fields[column]?.type;

	return type === 'number' || type === 'string' ? type : undefined;
}

/** The account columns are the framework's, so an application declares only its own. */
const ACCOUNT_FIELDS = Object.freeze({
	id: field.number(),
	name: field.string(),
	email: field.string(),
	email_lookup: field.string(),
	password: field.string(),
	is_admin: field.boolean(),
	is_active: field.boolean(),
	auth_version: field.number(),
	mfa_secret: field.nullable(field.string()),
	mfa_enabled: field.boolean(),
	mfa_recovery_codes: field.nullable(field.string()),
	mfa_last_totp_step: field.nullable(field.string()),
	session_valid_after: field.nullable(field.timestamp()),
	email_verified_at: field.nullable(field.timestamp()),
	created_at: field.timestamp(),
	updated_at: field.timestamp(),
});

const SECRET_COLUMNS = Object.freeze([
	'password',
	'email_lookup',
	'mfa_secret',
	'mfa_recovery_codes',
	'mfa_last_totp_step',
]);

type AccountRow<F extends ModelFields> = InferModelFields<typeof ACCOUNT_FIELDS & F>;

type AccountModelClass<F extends ModelFields> = AuthoredModelClass<
	AccountRow<F>,
	'id',
	Model<AccountRow<F>, 'id'>
> & {
	/**
	 * The account with this address in what the current scope can see, or null. The address is
	 * normalised as at sign-in, and found whether or not addresses are encrypted.
	 */
	findByEmail<C extends AnyModelClass>(
		this: C,
		email: string,
	): Promise<ClassModelInstance<C> | null>;
};

async function findAccountByEmail(account: AnyModelClass, email: string) {
	const facade = currentModelSession().model(account);

	const emails = getBindingPorts(modelStatics(facade).binding).emails;

	if (!emails) {
		throw new TypeError(
			'findByEmail needs the account model that defineAuth of the application names.',
		);
	}

	// What a request did not send, or sent as something else, is nobody's address.
	if (typeof email !== 'string') {
		return null;
	}

	return facade.query().where(emails(email)).first();
}

/** `fields` are the columns the application added to `users`. */
function defineAccountModel<F extends ModelFields = Record<never, never>>(options?: {
	readonly fields?: F;
}): AccountModelClass<F>;
function defineAccountModel({ fields }: { readonly fields?: ModelFields } = {}): unknown {
	const own = Object.keys(fields ?? {}).filter((name) => Object.hasOwn(ACCOUNT_FIELDS, name));

	if (own.length > 0) {
		throw new TypeError(`defineAccountModel already declares ${own.join(', ')}.`);
	}

	const model = declareModel<typeof ACCOUNT_FIELDS & ModelFields, 'id'>(
		{
			table: 'users',
			fields: { ...ACCOUNT_FIELDS, ...fields },
			defaultOrderBy: { column: 'id', direction: 'ASC' },
		},
		SECRET_COLUMNS,
	);

	// Defaults a subclass may replace; the database sets the timestamps.
	Object.defineProperties(model, {
		findByEmail: {
			value: function findByEmail(this: AnyModelClass, email: string) {
				return findAccountByEmail(this, email);
			},
		},
		$fillable: { value: Object.freeze(['name']) },
		$timestamps: { value: false },
	});

	return model;
}

export type {
	AnyModelClass,
	AuthoredModelClass,
	ClassModelInstance,
	ClassModelKey,
	ClassModelRow,
	InferModelFields,
	ModelClassOptions,
	ModelColumn,
	ModelField,
	ModelFields,
	ModelFieldType,
};
export {
	createModelDefinition,
	defineAccountModel,
	defineModel,
	encrypted,
	field,
	isModelClass,
	modelColumns,
	modelEncryptedColumns,
	modelFieldKind,
	modelTable,
};
