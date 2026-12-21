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

/** Render the structural input type of a JSON Schema. Validation constraints stay in OpenAPI. */
export function sdkSchemaType(
	schema: unknown,
	components: Readonly<Record<string, unknown>> = {},
	ancestors: ReadonlySet<unknown> = new Set(),
): string {
	if (schema === false) {
		return 'never';
	}

	if (!isRecord(schema) || ancestors.has(schema)) {
		return 'unknown';
	}

	const next = new Set(ancestors).add(schema);

	const render = (value: unknown) => sdkSchemaType(value, components, next);

	const parts: string[] = [];

	if (isLocalSchemaReference(schema.$ref)) {
		parts.push(render(resolveLocalSchemaReference(schema.$ref, components)));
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

		const fields = Object.entries(properties).map(([name, value]) =>
			sdkProperty(name, render(value), required.includes(name)),
		);

		if (!fields.length && schema.additionalProperties !== false) {
			return `{ [key: string]: ${render(schema.additionalProperties)} }`;
		}

		return fields.length ? `{ ${fields.join('; ')} }` : '{ [key: string]: never }';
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
