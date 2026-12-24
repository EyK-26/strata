/** The `--fields` grammar shared by every generator. */
import type { ModelFieldType } from '@getstrata/core/database/model';

import type { KeyColumn } from './tableDeclarations.ts';

/** Each grammar type: the model field that declares it. The migration column bears its name. */
const FIELD_TYPES = {
	string: 'string',
	text: 'string',
	integer: 'number',
	float: 'number',
	decimal: 'string',
	boolean: 'boolean',
	uuid: 'string',
	date: 'date',
	timestamp: 'timestamp',
	json: 'json',
	binary: 'binary',
} as const satisfies Record<string, ModelFieldType>;

type GrammarType = keyof typeof FIELD_TYPES;

/** A column's type: one the grammar names, or `bigint`, which a reference to such a key takes. */
type ColumnType = GrammarType | 'bigint';

/** The `field.*` that declares a column: a bigint arrives as a string. */
const modelFieldType = (type: ColumnType): ModelFieldType =>
	type === 'bigint' ? 'string' : FIELD_TYPES[type];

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
	/** Character limit of a `string` column; 255 unless stated. */
	readonly length?: number;
	/** Total and fraction digits of a `decimal` column; 20 and 6 unless stated. */
	readonly precision?: number;
	readonly scale?: number;
	/** The column's default, as the value of its type; JSON as its text. */
	readonly default?: string | number | boolean;
	/** The accessor and target of a `belongsTo` column, once resolved. */
	readonly relation?: {
		readonly method: string;
		readonly related: RelatedModel;
		/** The target is the model that declares the field. */
		readonly self?: boolean;
	};
	/** A nested resource takes it from the route: no request may set it. */
	readonly fromRoute?: boolean;
}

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

const RESERVED_COLUMNS = new Set(['id', 'tenant_id', 'created_at', 'updated_at', 'deleted_at']);

/** A plain lowercase identifier: safe unquoted as a TypeScript key and as a PostgreSQL name. */
const IDENTIFIER = /^[a-z][a-z0-9_]*$/;

const MAX_IDENTIFIER_LENGTH = 63;

const USAGE = `name:type[?][=default][:unique|:index], or relation:belongsTo[:Model][?]. Types: ${Object.keys(FIELD_TYPES).join(', ')}.`;

function isColumnType(value: string): value is GrammarType {
	return Object.hasOwn(FIELD_TYPES, value);
}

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

/** The default `text` states for a column of `type`, or nothing when the column cannot hold it. */
function defaultValue(type: Exclude<GrammarType, 'binary'>, text: string): FieldSpec['default'] {
	switch (type) {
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
			return /^-?\d{1,14}(?:\.\d{1,6})?$/.test(text) ? text : undefined;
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

	const belongsTo = declared.replace(/\?$/, '') === 'belongsTo';

	// `belongsTo:Model` names the target; a modifier is lowercase.
	const target = belongsTo && /^[A-Z][A-Za-z0-9]*\??$/.test(rest[0] ?? '') ? rest[0] : undefined;

	const modifiers = target === undefined ? rest : rest.slice(1);

	const nullable = declared.endsWith('?') || (target?.endsWith('?') ?? false);

	const type = declared.replace(/\?$/, '');

	if (!declared) {
		throw new Error(`Field ${JSON.stringify(item)} has no type. Expected ${USAGE}`);
	}

	if (!belongsTo && !isColumnType(type)) {
		throw new Error(
			`Unknown field type ${JSON.stringify(type)} for ${name}. Valid types: ${Object.keys(FIELD_TYPES).join(', ')}, or belongsTo.`,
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

	if (unique && ['boolean', 'json', 'binary'].includes(type)) {
		throw new Error(`A ${type} field cannot be unique: ${name}.`);
	}

	let fallback: FieldSpec['default'];

	if (text !== undefined) {
		if (!isColumnType(type) || type === 'binary') {
			throw new Error(`A ${type} field takes no default: ${name}.`);
		}

		if (unique) {
			throw new Error(`Every row would take the same default, so ${name} cannot be unique.`);
		}

		// Control characters would not survive into the generated source as written.
		let reason = '';

		try {
			fallback = /\p{Cc}/u.test(text) ? undefined : defaultValue(type, text);
		} catch (error) {
			reason = error instanceof Error ? ` ${error.message}` : '';
		}

		if (fallback === undefined) {
			throw new Error(`${JSON.stringify(text)} is not a ${type} default for ${name}.${reason}`);
		}
	}

	const column = belongsTo ? `${name}_id` : name;

	checkName(name, column, primaryKey);

	return {
		name: column,
		type: isColumnType(type) ? type : 'integer',
		nullable,
		unique,
		index: modifiers.includes('index'),
		...(fallback === undefined ? {} : { default: fallback }),
		...(belongsTo ? { belongsTo: name } : {}),
		...(target ? { target: target.replace(/\?$/, '') } : {}),
	};
}

/** Parse a `--fields` value. `primaryKey` is the key column the generator adds itself. */
function parseFields(value: string, primaryKey = 'id'): ParsedField[] {
	const items = value.split(',').filter((item) => item.trim());

	if (!items.length) {
		throw new Error(`--fields needs at least one field: ${USAGE}`);
	}

	const fields = items.map((item) => parseField(item, primaryKey));

	const seen = new Set<string>();

	for (const { name } of fields) {
		if (seen.has(name)) {
			throw new Error(`Field ${name} is declared twice.`);
		}

		seen.add(name);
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
const DECIMAL = { precision: 20, scale: 6 } as const;

export { DECIMAL, modelFieldType, NAME_FIELD, parseFields, takeOption };
