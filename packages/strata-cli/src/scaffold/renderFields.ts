/** What each declared field contributes to the generated files. */
import type { ModelFieldType } from '@getstrata/core/database/model';

import { type ColumnType, DECIMAL, FIELD_TYPES, type FieldSpec, isClientSet } from './fields.ts';
import { escapeUnprintable, tsString } from './literals.ts';

/** A column of a model's `fields` block. */
interface ModelEntry {
	readonly name: string;
	readonly type: ModelFieldType;
	readonly nullable: boolean;
}

function modelEntry({ name, type, nullable }: FieldSpec): ModelEntry {
	return { name, type: FIELD_TYPES[type], nullable };
}

function fieldSource(type: ModelFieldType, nullable: boolean): string {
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

	return `table.${type === 'bigint' ? 'bigInteger' : type}("${name}")`;
}

function defaultCall({ default: value }: FieldSpec): string {
	if (value === undefined) {
		return '';
	}

	return `.default(${typeof value === 'string' ? tsString(value) : String(value)})`;
}

/** The options of a `foreignKey` call: one that crosses tenants, one that clears on delete. */
function keyOptions(crossing: boolean, clears: boolean): string {
	const options = [
		...(crossing ? ['acrossTenants: true'] : []),
		...(clears ? ['onDelete: "set null"'] : []),
	];

	return options.length ? `, { ${options.join(', ')} }` : '';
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

			// An account's `tenant_id` is its home workspace: members of others are referenced too.
			const crossing = tenant && related.accountDirectory;

			const conventional =
				!crossing &&
				related.key === 'id' &&
				(related.column === 'integer' || related.column === 'bigint');

			if (conventional) {
				const size = related.column === 'integer' ? ', "integer"' : '';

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
						? `table.foreignKey(["${name}"], "${related.table}", ["${related.key}"]${keyOptions(crossing, onDelete !== '')});`
						: `table.foreignKey(["tenant_id", "${name}"], "${related.table}", ["${scoped}", "${related.key}"]);`,
				);
			}
		}

		if (spec.unique) {
			constraints.push(`table.unique(${tenantScoped(name)});`);
		} else if (spec.index) {
			constraints.push(`table.index(${tenantScoped(name)});`);
		}
	}

	return [...columns, ...constraints];
}

const RANDOM_INTEGER = 'Math.floor(Math.random() * 1_000_000_000)';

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

		return tsString(type === 'decimal' ? paddedDecimal(value, spec) : value);
	}

	if (nullable) {
		return 'null';
	}

	switch (type) {
		case 'string':
		case 'text':
			return unique
				? 'crypto.randomUUID()'
				: JSON.stringify(
						(name === 'name' ? `${className} example` : `Example ${name}`).slice(0, spec.length),
					);
		case 'integer':
			return unique ? RANDOM_INTEGER : '1';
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
		case 'date':
			return unique
				? `new Date(${RANDOM_INTEGER} * 1_000).toISOString().slice(0, 10)`
				: 'new Date().toISOString().slice(0, 10)';
		case 'timestamp':
			return unique
				? `new Date(${RANDOM_INTEGER} * 1_000).toISOString()`
				: 'new Date().toISOString()';
		case 'json':
			return '{}';
		case 'binary':
			return 'new Uint8Array([1])';
	}
}

/** Values travel as JSON, which has no bytes: binary columns stay out of requests and output. */
const isExposed = ({ type }: FieldSpec) => type !== 'binary';

/** A column a request names. */
const isRequestField = (spec: FieldSpec) => isExposed(spec) && isClientSet(spec);

/** What `store` adds to the input for the owner, as an entry of the second argument of `create`. */
function ownerEntry(fields: readonly FieldSpec[]): string | undefined {
	const owner = fields.find((spec) => spec.owner);

	return owner && `${owner.name}: Number(user.id)`;
}

function typeRules(spec: FieldSpec): string[] {
	const { type, length } = spec;

	switch (type) {
		case 'string':
			return ['stringRule()', `maxLength(${length ?? 255})`];
		case 'text':
			return ['stringRule()'];
		case 'integer':
			return ['integerRange(-2_147_483_648, 2_147_483_647)'];
		case 'bigint':
			// A key is positive.
			return [spec.relation ? 'bigintString(1n)' : 'bigintString()'];
		case 'enum':
			return [`enumRule([${enumValues(spec)}])`];
		case 'float':
			return ['numberRule()'];
		case 'decimal': {
			const { scale, whole } = digits(spec);

			// NUMERIC bounds both sides of the point; more digits would fail at the database. With
			// precision equal to scale no integer digit fits but a zero.
			const integer = whole > 0 ? `[0-9]{1,${whole}}` : '0?';

			return [`decimal(0, ${scale})`, `pattern(/^[+-]?${integer}(?:[.]|$)/)`];
		}
		case 'boolean':
			return ['booleanRule()'];
		case 'uuid':
			return [
				'stringRule()',
				'pattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)',
			];
		case 'date':
			return ['dateRule()'];
		case 'timestamp':
			return ['dateTimeRule()'];
		case 'json':
			return ['jsonRule()'];
		default:
			return [];
	}
}

/** The rules of one field; an `optional` one may be left out. */
function requestRules(spec: FieldSpec, optional: boolean): string[] {
	return [
		...(optional ? ['sometimes()'] : []),
		spec.nullable ? 'nullable()' : spec.type === 'json' ? 'present()' : 'required()',
		...typeRules(spec),
	];
}

/** The request method that holds each account reference to the workspace's members. */
function memberRules(columns: readonly string[]): string {
	return `  protected override databaseRules() {
    return { ${columns.map((column) => `${column}: activeWorkspaceMember()`).join(', ')} };
  }`;
}

/**
 * A request class over `fields`. A `partial` one (updates) validates only the fields the client
 * sends. A nullable field accepts `null`, which clears the column.
 */
function renderRequest(
	className: string,
	fields: readonly FieldSpec[],
	{
		partial = false,
		named = false,
		web = false,
		tenant,
	}: { partial?: boolean; named?: boolean; web?: boolean; tenant: boolean },
): string {
	const rules = fields.filter(isRequestField).map((spec) => ({
		name: spec.name,
		// A column with a default may be left out of a create.
		list: requestRules(spec, partial || spec.default !== undefined),
	}));

	const imports = [
		...new Set(rules.flatMap(({ list }) => list.map((rule) => rule.slice(0, rule.indexOf('('))))),
	].sort();

	// An account id alone says nothing about this workspace: the reference must name a member.
	const members = tenant
		? fields
				.filter((spec) => isRequestField(spec) && spec.relation?.related.accountDirectory)
				.map((spec) => spec.name)
		: [];

	// A web request also takes the fields of an HTML form.
	const base = web ? 'WebFormRequest' : 'FormRequest';

	return `import { ${base} } from "@getstrata/core/http/${web ? 'webFormRequest' : 'formRequest'}";
${members.length ? 'import { activeWorkspaceMember } from "@getstrata/bootstrap/membershipService";\n' : ''}import { ${imports.join(', ')} } from "@getstrata/core/validation/rules";

${named ? 'export ' : ''}class ${className} extends ${base}.rules({
${rules.map(({ name, list }) => `  ${name}: [${list.join(', ')}],`).join('\n')}
}) {${members.length ? `\n${memberRules(members)}\n` : ''}}
${
	named
		? ''
		: `
type ${className}Data = ReturnType<${className}["validatePayload"]>;

export default ${className};
export type { ${className}Data };
`
}`;
}

function presenterField(spec: FieldSpec): { entry: string; dates: boolean } {
	const { name, type, nullable } = spec;

	const value = `record.get("${name}")`;

	const schema = {
		string: '{ type: "string" }',
		text: '{ type: "string" }',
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

	// A unique column needs a new value on every run.
	const distinct = factoryValue({ ...spec, nullable: false }, '');

	const [first = '', second = first] = (spec.values ?? []).map(tsString);

	const values = (
		{
			string: unique ? ['crypto.randomUUID()', 'crypto.randomUUID()'] : ['"Example"', '"Renamed"'],
			text: unique ? ['crypto.randomUUID()', 'crypto.randomUUID()'] : ['"Example"', '"Renamed"'],
			integer: unique ? [RANDOM_INTEGER, RANDOM_INTEGER] : ['7', '8'],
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
	migrationColumns,
	modelEntry,
	ownerEntry,
	presenterFields,
	renderRequest,
	testValue,
	requestRules,
	presenterField,
	memberRules,
};
