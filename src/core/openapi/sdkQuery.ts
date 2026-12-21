import {
	isLocalSchemaReference,
	isRecord,
	isScalar,
	resolveLocalSchemaReference,
} from './sdkSchema';

interface SdkQueryParameter {
	readonly name: string;
	readonly schema?: unknown;
	readonly style?: unknown;
	readonly explode?: unknown;
	readonly allowReserved?: unknown;
}

const scalarTypes = new Set(['string', 'integer', 'number', 'boolean', 'null']);

type QueryShape = 'scalar' | 'array' | 'object';

function queryShape(
	schema: unknown,
	components: Readonly<Record<string, unknown>>,
	ancestors = new Set<unknown>(),
): QueryShape | undefined {
	if (!isRecord(schema) || ancestors.has(schema)) {
		return undefined;
	}

	const next = new Set(ancestors).add(schema);

	const shape = (child: unknown) => queryShape(child, components, next);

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

export function sdkQuerySerialization(
	parameter: SdkQueryParameter,
	components: Readonly<Record<string, unknown>> | undefined,
	operation: string,
) {
	const {
		name,
		schema,
		style = 'form',
		explode = style === 'form',
		allowReserved = false,
	} = parameter;

	const fail = (reason: string): never => {
		throw new Error(
			`Cannot generate TypeScript SDK for ${operation} query parameter ${JSON.stringify(name)}: ${reason}.`,
		);
	};

	const shape = queryShape(schema, components ?? {});

	if (!shape) {
		return fail(
			'expected a scalar schema, an array of scalars, or a flat object with scalar properties',
		);
	}

	if (typeof explode !== 'boolean' || allowReserved !== false) {
		return fail('expected a boolean explode and allowReserved omitted or false');
	}

	if (style === 'form') {
		if (shape === 'scalar') {
			return 'scalar';
		}

		if (shape === 'array') {
			return explode ? 'repeat' : 'array';
		}

		return explode ? 'properties' : 'object';
	}

	if (style === 'deepObject' && shape === 'object' && explode) {
		return 'deepObject';
	}

	return fail(
		`unsupported serialization for ${shape} with style ${JSON.stringify(style)} and explode ${explode}`,
	);
}

/** Encode individual values first so a data comma stays distinct from a form delimiter. */
export function sdkQueryComponent(value: string): string {
	return new URLSearchParams([['', value]]).toString().slice(1);
}

export const sdkStructuredQuery = [
	'  #appendQuery(query: string[], owners: globalThis.Map<string, string>, name: string, value: unknown, style: "scalar" | "repeat" | "array" | "properties" | "object" | "deepObject"): void {',
	'    const component = (input: unknown) => {',
	'      if (input !== null && typeof input !== "string" && typeof input !== "number" && typeof input !== "boolean") {',
	'        throw new globalThis.TypeError("Expected a scalar value in query parameter " + name);',
	'      }',
	'      return new globalThis.URLSearchParams([["", globalThis.String(input)]]).toString().slice(1);',
	'    };',
	'    const append = (key: string, encoded: string) => {',
	'      const encodedKey = component(key);',
	'      const owner = owners.get(encodedKey);',
	'      if (owner !== undefined && owner !== name) {',
	'        throw new globalThis.TypeError("Query key " + key + " is shared by parameters " + owner + " and " + name);',
	'      }',
	'      owners.set(encodedKey, name);',
	'      query.push(encodedKey + "=" + encoded);',
	'    };',
	'    if (style === "scalar") {',
	'      append(name, component(value));',
	'    } else if (style === "array" || style === "repeat") {',
	'      if (!globalThis.Array.isArray(value)) throw new globalThis.TypeError("Expected an array in query parameter " + name);',
	'      const items = globalThis.Array.from(value, component);',
	'      if (style === "array") append(name, items.join(","));',
	'      else for (const item of items) append(name, item);',
	'    } else {',
	'      if (!value || typeof value !== "object" || globalThis.Array.isArray(value)) {',
	'        throw new globalThis.TypeError("Expected an object in query parameter " + name);',
	'      }',
	'      const entries = globalThis.Object.entries(value).filter(([, entry]) => entry !== undefined);',
	'      if (style === "object") {',
	'        append(name, entries.flatMap(([key, entry]) => [component(key), component(entry)]).join(","));',
	'      } else for (const [key, entry] of entries) {',
	'        append(style === "deepObject" ? name + "[" + key + "]" : key, component(entry));',
	'      }',
	'    }',
	'  }',
	'',
];
