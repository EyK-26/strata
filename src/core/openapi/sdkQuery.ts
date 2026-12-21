import { sdkFormShape } from './sdkSchema';

interface SdkQueryParameter {
	readonly name: string;
	readonly schema?: unknown;
	readonly style?: unknown;
	readonly explode?: unknown;
	readonly allowReserved?: unknown;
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

	const shape = sdkFormShape(schema, components ?? {});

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
	'  #appendQuery(query: string[], owners: globalThis.Map<string, string>, name: string, value: unknown, style: "scalar" | "repeat" | "array" | "properties" | "object" | "deepObject", required: boolean): void {',
	'    const entryCount = query.length;',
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
	'    if (required && query.length === entryCount) {',
	'      throw new globalThis.TypeError("Required operation query parameter " + name + " must produce at least one query entry");',
	'    }',
	'  }',
	'',
];
