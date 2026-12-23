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
