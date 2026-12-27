/** The `--fields` grammar shared by every generator. */
import type { ModelFieldType } from '#core/database/modelAuthoring';
import { rule } from '#core/validation/rules';

import type { KeyColumn } from './tableDeclarations.ts';

/**
 * Each grammar type: the model field that declares it, and the PostgreSQL types that are read as
 * it. The migration column bears its name.
 */
const FIELD_TYPES = {
	string: { field: 'string', columns: ['character varying', 'character'] },
	// Also what a column is read as when the grammar has no name for it.
	text: {
		field: 'string',
		columns: [
			'text',
			'citext',
			'time without time zone',
			'time with time zone',
			'interval',
			'inet',
			'cidr',
			'macaddr',
		],
	},
	integer: { field: 'number', columns: ['integer', 'smallint'] },
	float: { field: 'number', columns: ['double precision', 'real'] },
	// Bun returns these two as strings, which keeps every digit.
	decimal: { field: 'string', columns: ['numeric'] },
	bigint: { field: 'string', columns: ['bigint'] },
	enum: { field: 'string', columns: [] },
	boolean: { field: 'boolean', columns: ['boolean'] },
	uuid: { field: 'string', columns: ['uuid'] },
	date: { field: 'date', columns: ['date'] },
	timestamp: {
		field: 'timestamp',
		columns: ['timestamp with time zone', 'timestamp without time zone'],
	},
	json: { field: 'json', columns: ['json', 'jsonb'] },
	binary: { field: 'binary', columns: ['bytea'] },
	// Stored as ciphertext in a text column, and read as the string.
	encrypted: { field: 'string', columns: [] },
} as const satisfies Record<string, { field: ModelFieldType; columns: readonly string[] }>;

type ColumnType = keyof typeof FIELD_TYPES;

/** The model a `belongsTo` field points at. */
interface RelatedModel {
	readonly className: string;
	readonly file: string;
	readonly table: string;
	readonly key: string;
	readonly keyType: 'number' | 'string';
	/** The key's column, which the referencing column must match. */
	readonly column: KeyColumn;
	/** Set when the related table is tenant-isolated: a reference then stays inside the tenant. */
	readonly tenantColumn?: string;
	/** The `users` directory, whose identities belong to no one workspace. */
	readonly accountDirectory: boolean;
}

/** One declared column. */
interface FieldSpec {
	readonly name: string;
	readonly type: ColumnType;
	readonly nullable: boolean;
	readonly unique: boolean;
	readonly index: boolean;
	/** An `integer` column that holds 16 bits, as only an existing table can have. */
	readonly smallint?: boolean;
	/** Character limit of a `string` column; 255 unless stated. */
	readonly length?: number;
	/** Total and fraction digits of a `decimal` column; 20 and 6 unless stated. */
	readonly precision?: number;
	readonly scale?: number;
	/** The values of an `enum` column. */
	readonly values?: readonly string[];
	/** The column's default, as the value of its type; JSON as its text. */
	readonly default?: string | number | boolean;
	/** The database has a default for it, which only the column knows. */
	readonly hasDefault?: boolean;
	/** `$fillable` does not list it: it is shown, and no request sets it. */
	readonly readOnly?: boolean;
	/** `$hidden` keeps it out of responses, and so out of requests. */
	readonly hidden?: boolean;
	/** The accessor and target of a `belongsTo` column, once resolved. */
	readonly relation?: {
		readonly method: string;
		readonly related: RelatedModel;
		/** The target is the model that declares the field. */
		readonly self?: boolean;
	};
	/** A nested resource takes it from the route: no request may set it. */
	readonly fromRoute?: boolean;
	/** The `user` relation to `User`: the signed-in user, never what a request says. */
	readonly owner?: boolean;
}

/** Whether a request may set the column. */
const isClientSet = ({ fromRoute, owner, readOnly, hidden }: FieldSpec) =>
	!fromRoute && !owner && !readOnly && !hidden;

/** A create may leave it out. */
const isOptional = (spec: FieldSpec) => spec.default !== undefined || spec.hasDefault === true;

/** A parsed field; a `belongsTo` one still names its relation and target only. */
type ParsedField = Omit<FieldSpec, 'relation'> & {
	readonly belongsTo?: string;
	/** The model named after `belongsTo:`; the relation's name picks it otherwise. */
	readonly target?: string;
};

/** What a resource has when `--fields` is not given. */
const NAME_FIELD: FieldSpec = Object.freeze({
	name: 'name',
	type: 'string',
	nullable: false,
	unique: false,
	index: false,
});

/** The column a `unique` or `index` encrypted field is found by. */
const lookupColumn = (name: string) => `${name}_lookup`;

const RESERVED_COLUMNS = new Set(['id', 'tenant_id', 'created_at', 'updated_at', 'deleted_at']);

/** A plain lowercase identifier: safe unquoted as a TypeScript key and as a PostgreSQL name. */
const IDENTIFIER = /^[a-z][a-z0-9_]*$/;

const MAX_IDENTIFIER_LENGTH = 63;

const TYPE_NAMES = Object.keys(FIELD_TYPES)
	.map((type) => ({ decimal: 'decimal[(precision,scale)]', enum: 'enum(a,b)' })[type] ?? type)
	.join(', ');

const USAGE = `name:type[?][=default][:unique|:index], or relation:belongsTo[:Model][?]. Types: ${TYPE_NAMES}.`;

const DECIMAL = { precision: 20, scale: 6 } as const;

/** The values an `enum` may list. */
const ENUM_VALUE = /^[A-Za-z0-9_-]+$/;

function isColumnType(value: string): value is ColumnType {
	return Object.hasOwn(FIELD_TYPES, value);
}

/** The grammar type of a column, by its PostgreSQL type. */
const COLUMN_TYPES: ReadonlyMap<string, ColumnType> = new Map(
	Object.keys(FIELD_TYPES)
		.filter(isColumnType)
		.flatMap((type) =>
			FIELD_TYPES[type].columns.map((column): [string, ColumnType] => [column, type]),
		),
);

function checkName(name: string, column: string, primaryKey: string): void {
	if (!IDENTIFIER.test(name) || ['constructor', 'prototype'].includes(name)) {
		throw new Error(
			`Invalid field name ${JSON.stringify(name)}. Use a lowercase identifier such as published_at.`,
		);
	}

	if (column.length > MAX_IDENTIFIER_LENGTH) {
		throw new Error(`Field name ${column} exceeds PostgreSQL's 63-character limit.`);
	}

	if (column === primaryKey || RESERVED_COLUMNS.has(column)) {
		throw new Error(
			`Field ${column} is reserved: the generators add the key, tenant and bookkeeping columns themselves.`,
		);
	}
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** A calendar date PostgreSQL accepts: it has no year zero. */
function isDate(text: string): boolean {
	const day = new Date(`${text}T00:00:00Z`);

	return (
		/^\d{4}-\d{2}-\d{2}$/.test(text) &&
		!text.startsWith('0000') &&
		Number.isFinite(day.getTime()) &&
		day.toISOString().startsWith(text)
	);
}

/** As a TypeScript literal these keys would not be the plain properties they are in JSON. */
function plainKeys(key: string, value: unknown): unknown {
	if (key === '__proto__' || key === 'constructor') {
		throw new TypeError(`A JSON default may not have the key ${key}.`);
	}

	return value;
}

/**
 * A time and offset that name an instant, in the years the column's readers take: an offset can
 * move it out of them.
 */
function isInstant(text: string): boolean {
	const instant = Date.parse(text);

	return Number.isFinite(instant) && /^(?!0000|[+-])/.test(new Date(instant).toISOString());
}

/** Throws the reason when `text` is not JSON a literal can hold. */
function parseJson(text: string): string {
	return JSON.stringify(JSON.parse(text, plainKeys));
}

/** What the parentheses of `decimal(precision,scale)` or `enum(a,b)` say about the column. */
function typeArguments(
	name: string,
	type: string,
	list: string | undefined,
): Pick<FieldSpec, 'precision' | 'scale' | 'values'> {
	if (type === 'enum') {
		const values = (list ?? '').split(',').map((value) => value.trim());

		const bad = values.find((value) => !ENUM_VALUE.test(value));

		if (bad !== undefined) {
			throw new Error(
				bad
					? `${JSON.stringify(bad)} is not an enum value for ${name}: use letters, digits, "_" and "-".`
					: `${name} has an empty enum value: list them as enum(draft,published).`,
			);
		}

		const twice = values.find((value, index) => values.indexOf(value) !== index);

		if (twice !== undefined) {
			throw new Error(`${name} lists the enum value ${twice} twice.`);
		}

		return { values };
	}

	if (list === undefined) {
		return {};
	}

	if (type !== 'decimal') {
		throw new Error(`A ${type} field takes nothing in parentheses: ${name}.`);
	}

	const [, precision, scale] = /^\s*(\d+)\s*,\s*(\d+)\s*$/.exec(list)?.map(Number) ?? [];

	if (
		precision === undefined ||
		scale === undefined ||
		precision < 1 ||
		precision > 1000 ||
		scale > precision
	) {
		throw new Error(
			`decimal(${list}) is not a precision for ${name}: use decimal(precision,scale), with a precision from 1 to 1000 and a scale no larger than it.`,
		);
	}

	return { precision, scale };
}

/** Whether `text` fits NUMERIC(precision, scale) as written. */
function fitsDecimal(
	text: string,
	{ precision = DECIMAL.precision, scale = DECIMAL.scale }: Pick<FieldSpec, 'precision' | 'scale'>,
): boolean {
	const [, whole, fraction = ''] = /^-?(\d+)(?:\.(\d+))?$/.exec(text) ?? [];

	return (
		whole !== undefined &&
		whole.replace(/^0+/, '').length <= precision - scale &&
		fraction.length <= scale
	);
}

/** The default `text` states for a column of `type`, or nothing when the column cannot hold it. */
function defaultValue(
	type: Exclude<ColumnType, 'binary' | 'encrypted'>,
	text: string,
	shape: Pick<FieldSpec, 'precision' | 'scale' | 'values'>,
): FieldSpec['default'] {
	switch (type) {
		case 'enum':
			return shape.values?.includes(text) ? text : undefined;
		case 'bigint':
			// As written in decimal, `-007` is -7: the rule then judges the range.
			return /^-?\d+$/.test(text) ? rule.bigint().normalize(String(BigInt(text))) : undefined;
		case 'string':
			return text && text.length <= 255 ? text : undefined;
		case 'text':
			return text || undefined;
		case 'integer': {
			const value = Number(text);

			return /^-?\d+$/.test(text) && value >= -2_147_483_648 && value <= 2_147_483_647
				? value
				: undefined;
		}
		case 'float':
			return /^-?\d+(?:\.\d+)?$/.test(text) && Number.isFinite(Number(text))
				? Number(text)
				: undefined;
		case 'decimal':
			return fitsDecimal(text, shape) ? text : undefined;
		case 'boolean':
			return text === 'true' ? true : text === 'false' ? false : undefined;
		case 'uuid':
			return UUID.test(text) ? text.toLowerCase() : undefined;
		case 'date':
			return isDate(text) ? text : undefined;
		case 'timestamp':
			return TIMESTAMP.test(text) && isDate(text.slice(0, 10)) && isInstant(text)
				? text
				: undefined;
		case 'json':
			return parseJson(text);
	}
}

/** Whether each parenthesis of `text` closes one opened before it, and none is left open. */
function pairs(text: string): boolean {
	let open = 0;

	for (const character of text) {
		open += character === '(' ? 1 : character === ')' ? -1 : 0;

		if (open < 0) {
			return false;
		}
	}

	return open === 0;
}

/** `name:type[?][=default][:modifier]`. A default may hold `:`; only trailing modifiers end it. */
function splitDefault(item: string) {
	const equals = item.indexOf('=');

	if (equals < 0) {
		return { parts: item.split(':'), text: undefined };
	}

	const modifiers: string[] = [];

	let text = item.slice(equals + 1);

	for (let found = /:(unique|index)$/.exec(text); found; found = /:(unique|index)$/.exec(text)) {
		modifiers.unshift(found[1] ?? '');
		text = text.slice(0, found.index);
	}

	return { parts: [...item.slice(0, equals).split(':'), ...modifiers], text };
}

function parseField(item: string, primaryKey: string): ParsedField {
	const { parts, text } = splitDefault(item.trim());

	const [name = '', declared = '', ...rest] = parts;

	// `type`, `type(arguments)`, either with `?`.
	const [, type = declared, list, optional] = /^(\w+)(?:\(([^()]*)\))?(\?)?$/.exec(declared) ?? [];

	const belongsTo = type === 'belongsTo';

	// `belongsTo:Model` names the target; a modifier is lowercase.
	const target = belongsTo && /^[A-Z][A-Za-z0-9]*\??$/.test(rest[0] ?? '') ? rest[0] : undefined;

	const modifiers = target === undefined ? rest : rest.slice(1);

	const nullable = optional !== undefined || (target?.endsWith('?') ?? false);

	if (!declared) {
		throw new Error(`Field ${JSON.stringify(item)} has no type. Expected ${USAGE}`);
	}

	if (!belongsTo && !isColumnType(type)) {
		throw new Error(
			`Unknown field type ${JSON.stringify(type)} for ${name}. Valid types: ${TYPE_NAMES}, or belongsTo.`,
		);
	}

	const unknown = modifiers.find((modifier) => modifier !== 'unique' && modifier !== 'index');

	if (unknown !== undefined) {
		throw new Error(
			`Unknown modifier ${JSON.stringify(unknown)} for ${name}. Valid modifiers: unique, index.`,
		);
	}

	if (new Set(modifiers).size !== modifiers.length || modifiers.length > 1) {
		throw new Error(`Give ${name} one of :unique or :index; a unique column is already indexed.`);
	}

	const unique = modifiers.includes('unique');

	const shape = typeArguments(name, type, list);

	if (unique && ['boolean', 'enum', 'json', 'binary'].includes(type)) {
		throw new Error(`A ${type} field cannot be unique: ${name}.`);
	}

	let fallback: FieldSpec['default'];

	if (text !== undefined) {
		if (!isColumnType(type) || type === 'binary' || type === 'encrypted') {
			throw new Error(`A ${type} field takes no default: ${name}.`);
		}

		if (unique) {
			throw new Error(`Every row would take the same default, so ${name} cannot be unique.`);
		}

		// The list is split at commas outside parentheses: either would take the next field along.
		if (text.includes(',') || !pairs(text)) {
			throw new Error(`The default of ${name} may not hold a comma or an unpaired parenthesis.`);
		}

		// Control characters would not survive into the generated source as written.
		let reason = '';

		try {
			fallback = /\p{Cc}/u.test(text) ? undefined : defaultValue(type, text, shape);
		} catch (error) {
			reason = error instanceof Error ? ` ${error.message}` : '';
		}

		if (fallback === undefined) {
			throw new Error(
				`${JSON.stringify(text)} is not ${/^[aei]/.test(type) ? 'an' : 'a'} ${type} default for ${name}.${reason}`,
			);
		}
	}

	const column = belongsTo ? `${name}_id` : name;

	checkName(name, column, primaryKey);

	if (type === 'encrypted' && (unique || modifiers.includes('index'))) {
		checkName(name, lookupColumn(column), primaryKey);
	}

	return {
		name: column,
		type: isColumnType(type) ? type : 'integer',
		nullable,
		unique,
		index: modifiers.includes('index'),
		...shape,
		...(fallback === undefined ? {} : { default: fallback }),
		...(belongsTo ? { belongsTo: name } : {}),
		...(target ? { target: target.replace(/\?$/, '') } : {}),
	};
}

/** Parse a `--fields` value. `primaryKey` is the key column the generator adds itself. */
function parseFields(value: string, primaryKey = 'id'): ParsedField[] {
	// A comma inside parentheses belongs to the type.
	const items = (value.match(/(?:\([^()]*\)|[^,])+/g) ?? []).filter((item) => item.trim());

	if (!items.length) {
		throw new Error(`--fields needs at least one field: ${USAGE}`);
	}

	const fields = items.map((item) => parseField(item, primaryKey));

	const seen = new Set<string>();

	for (const { name, type, unique, index } of fields) {
		const columns = type === 'encrypted' && (unique || index) ? [name, lookupColumn(name)] : [name];

		for (const column of columns) {
			if (seen.has(column)) {
				throw new Error(`Field ${column} is declared twice.`);
			}

			seen.add(column);
		}
	}

	return fields;
}

/** Split `--fields <value>` or `--fields=<value>` from the other arguments. */
function takeOption(args: readonly string[], option: string) {
	const rest: string[] = [];

	let value: string | undefined;

	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? '';

		const inline = arg.startsWith(`${option}=`);

		if (arg !== option && !inline) {
			rest.push(arg);
			continue;
		}

		if (value !== undefined) {
			throw new Error(`Specify ${option} only once.`);
		}

		value = inline ? arg.slice(option.length + 1) : args[++index];

		if (!value || value.startsWith('--')) {
			throw new Error(`${option} needs a value.`);
		}
	}

	return { value, rest };
}

export type { ColumnType, FieldSpec, ParsedField, RelatedModel };
export {
	COLUMN_TYPES,
	DECIMAL,
	FIELD_TYPES,
	isClientSet,
	isOptional,
	lookupColumn,
	NAME_FIELD,
	parseFields,
	takeOption,
};
