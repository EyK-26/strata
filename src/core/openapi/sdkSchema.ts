/** Keep optional own properties optional when Object.prototype supplies the same name. */
export function sdkProperty(name: string, type: string, required: boolean): string {
	const key = JSON.stringify(name);

	// A caller can omit an optional own property even when Object.prototype has the same name.
	const inherited =
		!required && Object.hasOwn(Object.prototype, name)
			? ` | globalThis.Object[globalThis.Extract<${key}, keyof globalThis.Object>]`
			: '';

	return `${key}${required ? '' : '?'}: ${type}${inherited}`;
}

/** The exported type aliases a schema can be written as instead of its structure. */
export interface SdkTypeNames {
	readonly reference: (reference: string) => string | undefined;
	readonly schema: (schema: unknown) => string | undefined;
}

/** Render the structural type of a JSON Schema. Validation constraints stay in OpenAPI. */
export function sdkSchemaType(
	schema: unknown,
	components: Readonly<Record<string, unknown>>,
	names: SdkTypeNames,
	ancestors: ReadonlySet<unknown> = new Set(),
): string {
	const alias = names.schema(schema);

	if (alias) {
		return alias;
	}

	if (schema === false) {
		return 'never';
	}

	if (!isRecord(schema) || ancestors.has(schema)) {
		return 'unknown';
	}

	const next = new Set(ancestors).add(schema);

	const render = (value: unknown) => sdkSchemaType(value, components, names, next);

	const parts: string[] = [];

	if (typeof schema.$ref === 'string') {
		const target = isLocalSchemaReference(schema.$ref)
			? resolveLocalSchemaReference(schema.$ref, components)
			: undefined;

		if (target === undefined) {
			throw new Error(`$ref ${JSON.stringify(schema.$ref)} is not a schema in components.schemas.`);
		}

		parts.push(names.reference(schema.$ref) ?? render(target));
	}

	if (isScalar(schema.const)) {
		parts.push(JSON.stringify(schema.const));
	}

	if (Array.isArray(schema.enum) && schema.enum.every(isScalar) && schema.enum.length) {
		parts.push(schema.enum.map((value) => JSON.stringify(value)).join(' | '));
	}

	for (const union of [schema.anyOf, schema.oneOf]) {
		if (Array.isArray(union) && union.length) {
			parts.push(union.map(render).join(' | '));
		}
	}

	if (Array.isArray(schema.allOf)) {
		parts.push(...schema.allOf.map(render));
	}

	const types = Array.isArray(schema.type) ? schema.type : [schema.type];

	const object = () => {
		const properties = isRecord(schema.properties) ? schema.properties : {};

		const required = Array.isArray(schema.required) ? schema.required : [];

		const entries = Object.entries(properties).map(([name, value]) => ({
			name,
			type: render(value),
			required: required.includes(name),
		}));

		const fields = entries.map((entry) => sdkProperty(entry.name, entry.type, entry.required));

		const extra = schema.additionalProperties;

		if (!fields.length) {
			return extra === false ? '{ [key: string]: never }' : `{ [key: string]: ${render(extra)} }`;
		}

		if (extra !== undefined && extra !== false) {
			// TypeScript requires the index type to cover every declared property.
			const types = [render(extra), ...entries.map((entry) => entry.type)];

			const open =
				types.includes('unknown') ||
				entries.some((entry) => !entry.required && Object.hasOwn(Object.prototype, entry.name));

			fields.push(
				`[key: string]: ${open ? 'unknown' : [...new Set([...types, 'undefined'])].map((type) => `(${type})`).join(' | ')}`,
			);
		}

		return `{ ${fields.join('; ')} }`;
	};

	const array = () => `(${render(schema.items)})[]`;

	const kind = (type: unknown) => {
		switch (type) {
			case 'object':
				return object();
			case 'array':
				return array();
			case 'integer':
			case 'number':
				return 'number';
			case 'string':
			case 'boolean':
			case 'null':
				return type;
			default:
				if (isRecord(schema.properties) || schema.additionalProperties !== undefined) {
					return object();
				}

				return schema.items === undefined ? 'unknown' : array();
		}
	};

	const type = [...new Set(types.map(kind))].join(' | ');

	// Literal constraints already encode the primitive type of valid constant/enum values.
	if (!isScalar(schema.const) && !Array.isArray(schema.enum) && type !== 'unknown') {
		parts.push(type);
	}

	const constraints = [...new Set(parts.filter((part) => part !== 'unknown'))];

	if (schema.nullable === true) {
		return `(${intersection(constraints)}) | null`;
	}

	return intersection(constraints);
}

function intersection(parts: readonly string[]): string {
	return parts.length > 1 ? parts.map((part) => `(${part})`).join(' & ') : (parts[0] ?? 'unknown');
}

export function isLocalSchemaReference(value: unknown): value is string {
	return typeof value === 'string' && value.startsWith('#/components/schemas/');
}

export function resolveLocalSchemaReference(
	reference: string,
	components: Readonly<Record<string, unknown>>,
): unknown {
	const key = reference
		.slice('#/components/schemas/'.length)
		.replace(/~1/g, '/')
		.replace(/~0/g, '~');

	return Object.hasOwn(components, key) ? components[key] : undefined;
}

/** Follow `$ref`s into components.schemas to the schema they name. */
export function dereferenceSchema(
	schema: unknown,
	components: Readonly<Record<string, unknown>>,
): unknown {
	const seen = new Set<unknown>();

	let current = schema;

	while (isRecord(current) && isLocalSchemaReference(current.$ref) && !seen.has(current)) {
		seen.add(current);
		current = resolveLocalSchemaReference(current.$ref, components);
	}

	return current;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isScalar(value: unknown): value is string | number | boolean | null {
	return (
		value === null ||
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'boolean'
	);
}

const scalarTypes = new Set(['string', 'integer', 'number', 'boolean', 'null']);

type FormShape = 'scalar' | 'array' | 'object';

/** Determine which values can use scalar form serialization without losing structure. */
export function sdkFormShape(
	schema: unknown,
	components: Readonly<Record<string, unknown>>,
	ancestors = new Set<unknown>(),
): FormShape | undefined {
	if (!isRecord(schema) || ancestors.has(schema)) {
		return undefined;
	}

	const next = new Set(ancestors).add(schema);

	const shape = (child: unknown) => sdkFormShape(child, components, next);

	const compositions = [schema.allOf, schema.anyOf, schema.oneOf].filter(Array.isArray);

	const siblings = [
		schema.type,
		schema.const,
		schema.enum,
		schema.properties,
		schema.items,
		schema.additionalProperties,
		...compositions,
	];

	if (schema.$ref !== undefined) {
		if (!isLocalSchemaReference(schema.$ref) || siblings.some((value) => value !== undefined)) {
			return undefined;
		}

		const referenced = shape(resolveLocalSchemaReference(schema.$ref, components));

		return schema.nullable === true && referenced !== 'scalar' ? undefined : referenced;
	}

	const types = Array.isArray(schema.type) ? schema.type : [schema.type];

	const typedScalar =
		types.length > 0 && types.every((type) => typeof type === 'string' && scalarTypes.has(type));

	const scalarEnum =
		Array.isArray(schema.enum) && schema.enum.length > 0 && schema.enum.every(isScalar);

	const literalScalar = isScalar(schema.const) || scalarEnum;

	const composedScalar =
		compositions.length > 0 &&
		compositions.every(
			(branches) => branches.length > 0 && branches.every((child) => shape(child) === 'scalar'),
		);

	if (
		(typedScalar || (schema.type === undefined && (literalScalar || composedScalar))) &&
		(schema.const === undefined || isScalar(schema.const)) &&
		(schema.enum === undefined || scalarEnum) &&
		(!compositions.length || composedScalar)
	) {
		return 'scalar';
	}

	if (
		schema.nullable === true ||
		schema.const !== undefined ||
		schema.enum !== undefined ||
		compositions.length
	) {
		return undefined;
	}

	const type = types.length === 1 ? types[0] : undefined;

	if (type === 'array' || (schema.type === undefined && schema.items !== undefined)) {
		return schema.prefixItems === undefined && shape(schema.items) === 'scalar'
			? 'array'
			: undefined;
	}

	if (
		type === 'object' ||
		(schema.type === undefined &&
			(schema.properties !== undefined || schema.additionalProperties !== undefined))
	) {
		const properties = isRecord(schema.properties) ? Object.values(schema.properties) : [];

		if (
			schema.patternProperties !== undefined ||
			!properties.every((child) => shape(child) === 'scalar')
		) {
			return undefined;
		}

		const extra = schema.additionalProperties;

		if (
			properties.length
				? extra === undefined || typeof extra === 'boolean'
				: extra === false || shape(extra) === 'scalar'
		) {
			return 'object';
		}
	}

	return undefined;
}
