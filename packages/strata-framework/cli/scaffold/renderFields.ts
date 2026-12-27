/** What each declared field contributes to the generated files. */
import type { ModelFieldType } from '#core/database/modelAuthoring';

import {
	type ColumnType,
	DECIMAL,
	FIELD_TYPES,
	type FieldSpec,
	isClientSet,
	isOptional,
	lookupColumn,
} from './fields.ts';
import { escapeUnprintable, tsString } from './literals.ts';

/** A column of a model's `fields` block. */
interface ModelEntry {
	readonly name: string;
	readonly type: ModelFieldType;
	readonly nullable: boolean;
	/** Set for an encrypted column; `lookup` names the column equality filters use. */
	readonly encrypted?: { readonly lookup?: string };
}

function modelEntry({ name, type, nullable, unique, index }: FieldSpec): ModelEntry {
	return {
		name,
		type: FIELD_TYPES[type].field,
		nullable,
		...(type === 'encrypted'
			? { encrypted: unique || index ? { lookup: lookupColumn(name) } : {} }
			: {}),
	};
}

function fieldSource(
	type: ModelFieldType,
	nullable: boolean,
	encrypted?: ModelEntry['encrypted'],
): string {
	if (encrypted) {
		const options = encrypted.lookup ? `{ lookup: ${tsString(encrypted.lookup)} }` : '';

		return `encrypted(${options})${nullable ? '.nullable()' : ''}`;
	}

	const source = `field.${type}()`;

	return nullable ? `field.nullable(${source})` : source;
}

/** The digits a `decimal` column holds, before and after the point. */
function digits({ precision = DECIMAL.precision, scale = DECIMAL.scale }: FieldSpec) {
	return { precision, scale, whole: precision - scale };
}

/** A value with as many whole digits and places as the column keeps: more would not fit. */
function shapedDecimal(spec: FieldSpec, integral: string, fraction: string): string {
	const { whole, scale } = digits(spec);

	const leading = whole > 0 ? integral.slice(-whole) : '0';

	return scale ? `${leading}.${fraction.padEnd(scale, '0').slice(0, scale)}` : leading;
}

/** The expression of a random value the column returns as written. */
function uniqueDecimal(spec: FieldSpec): string {
	const { whole, scale } = digits(spec);

	// Only the places can differ when no whole digit fits.
	const random = Math.min(whole > 0 ? whole : scale, 9);

	const number = `String(Math.floor(Math.random() * ${10 ** random}))`;

	if (whole > 0) {
		return scale ? `${number} + ".${'0'.repeat(scale)}"` : number;
	}

	const padded = `"0." + ${number}.padStart(${random}, "0")`;

	return scale > random ? `${padded} + "${'0'.repeat(scale - random)}"` : padded;
}

/** A decimal as PostgreSQL returns it from the column: padded to its scale. */
function paddedDecimal(value: string, spec: FieldSpec): string {
	const [whole = '0', fraction = ''] = value.split('.');

	const { scale } = digits(spec);

	return scale ? `${whole}.${fraction.padEnd(scale, '0')}` : whole;
}

/** The values of an `enum`, as the items of an array literal. */
const enumValues = ({ values = [] }: FieldSpec) => values.map(tsString).join(', ');

function columnCall(spec: FieldSpec): string {
	const { name, type, length } = spec;

	if (type === 'string') {
		return `table.string("${name}", ${length ?? 255})`;
	}

	if (type === 'decimal') {
		const { precision, scale } = digits(spec);

		return `table.decimal("${name}", ${precision}, ${scale})`;
	}

	if (type === 'enum') {
		return `table.enum("${name}", [${enumValues(spec)}])`;
	}

	if (type === 'encrypted') {
		return `table.text("${name}")`;
	}

	return `table.${type === 'bigint' ? 'bigInteger' : type}("${name}")`;
}

function defaultCall({ default: value }: FieldSpec): string {
	if (value === undefined) {
		return '';
	}

	return `.default(${typeof value === 'string' ? tsString(value) : String(value)})`;
}

/**
 * The schema builder lines that add `fields` to `table`. With `tenant`, unique constraints,
 * indexes and references are scoped to `tenant_id`, so one workspace can neither collide with
 * nor point at another's rows.
 */
function migrationColumns(fields: readonly FieldSpec[], tenant: boolean): string[] {
	const columns: string[] = [];

	const constraints: string[] = [];

	const tenantScoped = (name: string) => (tenant ? `["tenant_id", "${name}"]` : `"${name}"`);

	for (const spec of fields) {
		const { name, nullable, relation } = spec;

		const nullability = `${nullable ? '.nullable()' : ''}${defaultCall(spec)}`;

		const related = relation?.related;

		// Deleting an account must not depend on rows its workspace cannot see.
		const onDelete = related?.accountDirectory && nullable ? '.nullOnDelete()' : '';

		if (related?.accountDirectory && !nullable) {
			columns.push(
				'// Required: an account referenced here cannot be deleted while such a row exists.',
			);
		}

		if (!related) {
			columns.push(`${columnCall(spec)}${nullability};`);
		} else {
			const scoped = tenant ? related.tenantColumn : undefined;

			const conventional =
				related.key === 'id' && (related.column === 'integer' || related.column === 'bigint');

			if (conventional) {
				const size = related.column === 'bigint' ? ', "bigint"' : '';

				const constraint =
					scoped === undefined
						? 'constrained'
						: scoped === 'tenant_id'
							? 'constrainedToTenant'
							: undefined;

				columns.push(
					constraint
						? `table.foreignId("${name}"${size})${nullability}.${constraint}("${related.table}")${onDelete};`
						: `table.foreignId("${name}"${size})${nullability}.constrainedToTenant("${related.table}", "tenant_id", "${scoped}");`,
				);
			} else {
				// A `string` child would be shorter than a `text` key.
				columns.push(`${columnCall(spec)}${nullability};`);
				constraints.push(
					scoped === undefined
						? `table.foreignKey(["${name}"], "${related.table}", ["${related.key}"]${onDelete ? ', { onDelete: "set null" }' : ''});`
						: `table.foreignKey(["tenant_id", "${name}"], "${related.table}", ["${scoped}", "${related.key}"]);`,
				);
			}
		}

		// Ciphertext differs on every write: a constraint or index goes on its keyed hash.
		const constrained = spec.type === 'encrypted' ? lookupColumn(name) : name;

		if (spec.type === 'encrypted' && (spec.unique || spec.index)) {
			columns.push(`table.string("${constrained}", 64)${nullable ? '.nullable()' : ''};`);
		}

		if (spec.unique) {
			constraints.push(`table.unique(${tenantScoped(constrained)});`);
		} else if (spec.index) {
			constraints.push(`table.index(${tenantScoped(constrained)});`);
		}
	}

	return [...columns, ...constraints];
}

const RANDOM_INTEGER = 'Math.floor(Math.random() * 1_000_000_000)';

const RANDOM_SMALLINT = 'Math.floor(Math.random() * 32_000)';

const RANDOM_DAY = `new Date(${RANDOM_INTEGER} * 1_000).toISOString().slice(0, 10)`;

/** A random string, cut to the characters a shorter column holds. */
const uuidSample = ({ length = 36 }: FieldSpec) =>
	length < 36
		? `crypto.randomUUID().replaceAll("-", "").slice(0, ${length})`
		: 'crypto.randomUUID()';

/** A valid value for a factory or a seeder; distinct on every call for a unique column. */
function factoryValue(spec: FieldSpec, className: string): string {
	const { name, type, nullable, unique, default: value } = spec;

	// A record built in memory carries what the database would fill in, as it would read it.
	if (value !== undefined) {
		if (typeof value !== 'string') {
			return String(value);
		}

		// JSON is a TypeScript literal once nothing in it can reorder or break a line.
		if (type === 'json') {
			return escapeUnprintable(value);
		}

		if (type === 'date' || type === 'timestamp') {
			return `new Date(${tsString(value)})`;
		}

		return tsString(type === 'decimal' ? paddedDecimal(value, spec) : value);
	}

	if (nullable) {
		return 'null';
	}

	switch (type) {
		case 'string':
		case 'text':
		case 'encrypted':
			return unique
				? uuidSample(spec)
				: JSON.stringify(
						(name === 'name' ? `${className} example` : `Example ${name}`).slice(0, spec.length),
					);
		case 'integer':
			return unique ? (spec.smallint ? RANDOM_SMALLINT : RANDOM_INTEGER) : '1';
		case 'bigint':
			return unique ? `String(${RANDOM_INTEGER})` : '"1"';
		case 'enum':
			return tsString(spec.values?.[0] ?? '');
		case 'float':
			return unique ? 'Math.random()' : '1.5';
		case 'decimal':
			return unique ? uniqueDecimal(spec) : JSON.stringify(shapedDecimal(spec, '9', '99'));
		case 'boolean':
			return 'true';
		case 'uuid':
			return 'crypto.randomUUID()';
		// A `date` reads as midnight UTC.
		case 'date':
			return `new Date(${unique ? RANDOM_DAY : 'new Date().toISOString().slice(0, 10)'})`;
		case 'timestamp':
			return unique ? `new Date(${RANDOM_INTEGER} * 1_000)` : 'new Date()';
		case 'json':
			return '{}';
		case 'binary':
			return 'new Uint8Array([1])';
	}
}

/** Values travel as JSON, which has no bytes: binary columns stay out of requests and output. */
const isExposed = ({ type, hidden }: FieldSpec) => type !== 'binary' && !hidden;

/** A column a request names. */
const isRequestField = (spec: FieldSpec) => isExposed(spec) && isClientSet(spec);

/** What `store` adds to the input for the owner, as an entry of the second argument of `create`. */
function ownerEntry(fields: readonly FieldSpec[]): string | undefined {
	const owner = fields.find((spec) => spec.owner);

	return owner && `${owner.name}: user.id`;
}

function typeRules(spec: FieldSpec): string[] {
	const { type, length } = spec;

	switch (type) {
		case 'string':
		case 'encrypted':
			return ['rule.string()', `rule.maxLength(${length ?? 255})`];
		case 'text':
			return ['rule.string()'];
		case 'integer':
			return [
				spec.smallint
					? 'rule.integer({ minimum: -32_768, maximum: 32_767 })'
					: 'rule.integer({ minimum: -2_147_483_648, maximum: 2_147_483_647 })',
			];
		case 'bigint':
			// A key is positive.
			return [spec.relation ? 'rule.bigint(1n)' : 'rule.bigint()'];
		case 'enum':
			return [`rule.enum([${enumValues(spec)}])`];
		case 'float':
			return ['rule.number()'];
		case 'decimal': {
			const { scale, whole } = digits(spec);

			// NUMERIC bounds both sides of the point; more digits would fail at the database. With
			// precision equal to scale no integer digit fits but a zero.
			const integer = whole > 0 ? `[0-9]{1,${whole}}` : '0?';

			return [`rule.decimal(0, ${scale})`, `rule.pattern(/^[+-]?${integer}(?:[.]|$)/)`];
		}
		case 'boolean':
			return ['rule.boolean()'];
		case 'uuid':
			return [
				'rule.string()',
				'rule.pattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)',
			];
		case 'date':
			return ['rule.date()'];
		case 'timestamp':
			return ['rule.timestamp()'];
		case 'json':
			return ['rule.json()'];
		default:
			return [];
	}
}

/** The rules of one field; an `optional` one may be left out. */
function requestRules(spec: FieldSpec, optional: boolean): string[] {
	return [
		...(optional ? ['rule.sometimes()'] : []),
		spec.nullable ? 'rule.nullable()' : spec.type === 'json' ? 'rule.present()' : 'rule.required()',
		...typeRules(spec),
	];
}

const NUMBER_TYPES: ReadonlySet<string> = new Set(['integer', 'float']);

/**
 * The request method with the checks that query the database: each account reference names a
 * member of the workspace, and no other row holds the value of a unique column. An update
 * leaves out the row it changes.
 */
function databaseRulesMethod(
	members: readonly string[],
	uniques: readonly FieldSpec[],
	model: string,
	partial: boolean,
): string {
	const own = partial && uniques.length > 0;

	const except = own ? '.whereNotIn("id", [Number(id)])' : '';

	const entries = [
		...members.map((column) => `      ${column}: activeWorkspaceMember(),`),
		...uniques.map(({ name, type }) => {
			const value = NUMBER_TYPES.has(type) ? 'number' : 'string';

			return `      ${name}: unique((value: ${value}) => ${model}.where({ ${name}: value })${except}),`;
		}),
	];

	const parameters = own ? '_request: Request, { id }: Readonly<Record<string, string>>' : '';

	// Members alone fit one line.
	const object = uniques.length
		? `{\n${entries.join('\n')}\n    }`
		: `{ ${members.map((column) => `${column}: activeWorkspaceMember()`).join(', ')} }`;

	return `  protected override databaseRules(${parameters}) {
    return ${object};
  }`;
}

/** The request method that holds each account reference to the workspace's members. */
const memberRules = (columns: readonly string[]) => databaseRulesMethod(columns, [], '', false);

/**
 * A request class over `fields`. A `partial` one (updates) validates only the fields the client
 * sends. A nullable field accepts `null`, which clears the column.
 */
function renderRequest(
	className: string,
	fields: readonly FieldSpec[],
	{
		partial = false,
		web = false,
		tenant,
		model,
	}: {
		partial?: boolean;
		web?: boolean;
		tenant: boolean;
		/** With it, a `:unique` field is checked before the write. */
		model?: { readonly name: string; readonly from: string };
	},
): string {
	const rules = fields.filter(isRequestField).map((spec) => ({
		name: spec.name,
		// A column with a default may be left out of a create.
		list: requestRules(spec, partial || isOptional(spec)),
	}));

	// An account id alone says nothing about this workspace: the reference must name a member.
	const members = tenant
		? fields
				.filter((spec) => isRequestField(spec) && spec.relation?.related.accountDirectory)
				.map((spec) => spec.name)
		: [];

	const uniques = model ? fields.filter((spec) => isRequestField(spec) && spec.unique) : [];

	const imports = [
		members.length ? 'import { activeWorkspaceMember } from "@getstrata/framework/auth";\n' : '',
		model && uniques.length ? `import { ${model.name} } from ${model.from};\n` : '',
	].join('');

	const method =
		members.length || uniques.length
			? `\n${databaseRulesMethod(members, uniques, model?.name ?? '', partial)}\n`
			: '';

	// A web request also takes the fields of an HTML form.
	const base = web ? 'WebFormRequest' : 'FormRequest';

	return `import { ${base}, rule${uniques.length ? ', unique' : ''} } from "@getstrata/framework/validation";
${imports}
class ${className} extends ${base}.rules({
${rules.map(({ name, list }) => `  ${name}: [${list.join(', ')}],`).join('\n')}
}) {${method}}

export default ${className};
`;
}

function presenterField(spec: FieldSpec): { entry: string; dates: boolean } {
	const { name, type, nullable } = spec;

	const value = `record.get("${name}")`;

	const schema = {
		string: '{ type: "string" }',
		text: '{ type: "string" }',
		encrypted: '{ type: "string" }',
		integer: '{ type: "integer" }',
		bigint: '{ type: "string" }',
		enum: `{ type: "string", enum: [${enumValues(spec)}] }`,
		float: '{ type: "number" }',
		decimal: '{ type: "string" }',
		boolean: '{ type: "boolean" }',
		uuid: '{ type: "string", format: "uuid" }',
		date: '{ type: "string", format: "date" }',
		timestamp: '{ type: "string", format: "date-time" }',
		json: '{}',
		binary: '{}',
	}[type];

	const declared =
		nullable && type !== 'json' ? `{ anyOf: [${schema}, { type: "null" }] }` : schema;

	const dates = type === 'date' || type === 'timestamp';

	let read: string;

	if (type === 'json') {
		read = `(record) => JSON.parse(JSON.stringify(${value} ?? null))`;
	} else if (dates) {
		const slice = type === 'date' ? '.slice(0, 10)' : '';

		read = nullable
			? `(record) => {
      const value = ${value};

      return value === null ? null : serializeDate(value)${slice};
    }`
			: `(record) => serializeDate(${value})${slice}`;
	} else {
		read = `(record) => ${value}`;
	}

	return { entry: `  ${name}: { schema: ${declared}, read: ${read} },`, dates };
}

/** The `id` entry and one per field, for `defineJsonResource`. Binary columns are not exposed. */
function presenterFields(fields: readonly FieldSpec[], id?: string) {
	const rendered = fields.filter(isExposed).map(presenterField);

	return {
		entries: [...(id ? [id] : []), ...rendered.map(({ entry }) => entry)].join('\n'),
		dates: rendered.some(({ dates }) => dates),
	};
}

/** The JSON values the generated HTTP test creates and then updates one field with. */
function testValue(spec: FieldSpec): { create: string; update: string } {
	// A record cannot reference itself before it exists.
	if (spec.relation?.self) {
		return { create: 'null', update: 'null' };
	}

	const { type, unique, nullable } = spec;

	// A unique column needs a new value on every run; a date travels as text.
	const distinct =
		type === 'date'
			? RANDOM_DAY
			: type === 'timestamp'
				? `new Date(${RANDOM_INTEGER} * 1_000).toISOString()`
				: factoryValue({ ...spec, nullable: false }, '');

	const integer = spec.smallint ? RANDOM_SMALLINT : RANDOM_INTEGER;

	const [first = '', second = first] = (spec.values ?? []).map(tsString);

	const values = (
		{
			string: unique
				? [uuidSample(spec), uuidSample(spec)]
				: [
						JSON.stringify('Example'.slice(0, spec.length)),
						JSON.stringify('Renamed'.slice(0, spec.length)),
					],
			text: unique ? ['crypto.randomUUID()', 'crypto.randomUUID()'] : ['"Example"', '"Renamed"'],
			integer: unique ? [integer, integer] : ['7', '8'],
			bigint: ['"1"', '"2"'],
			float: unique ? ['Math.random()', 'Math.random()'] : ['1.5', '2.5'],
			decimal: unique
				? [distinct, distinct]
				: [
						JSON.stringify(shapedDecimal(spec, '19', '99')),
						JSON.stringify(shapedDecimal(spec, '24', '5')),
					],
			enum: [first, second],
			boolean: ['true', 'false'],
			uuid: ['crypto.randomUUID()', 'crypto.randomUUID()'],
			date: unique ? [distinct, distinct] : ['"2026-01-02"', '"2026-03-04"'],
			timestamp: unique
				? [distinct, distinct]
				: ['"2026-01-02T03:04:05.000Z"', '"2026-03-04T05:06:07.000Z"'],
			json: ['{ source: "test" }', '{ source: "update" }'],
			binary: ['null', 'null'],
			encrypted: unique
				? ['crypto.randomUUID()', 'crypto.randomUUID()']
				: ['"Example"', '"Renamed"'],
		} satisfies Record<ColumnType, readonly [string, string]>
	)[type];

	return { create: values[0], update: nullable ? 'null' : values[1] };
}

export type { ModelEntry };
export {
	factoryValue,
	fieldSource,
	isExposed,
	isRequestField,
	memberRules,
	migrationColumns,
	modelEntry,
	ownerEntry,
	presenterFields,
	renderRequest,
	testValue,
	requestRules,
	presenterField,
};
