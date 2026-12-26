import type { OpenApiJson, OpenApiSchema } from '../openapi/registeredRoute';

type JsonResourceField<T> = Readonly<{
	schema: OpenApiSchema;
	read: (source: T) => OpenApiJson;
	when?: (source: T) => boolean;
}>;

/** Declare the serialized fields and their wire schemas together, without exposing model data. */
function defineJsonResource<T>() {
	return <Fields extends Record<string, JsonResourceField<T>>>(fields: Fields) => {
		const entries = Object.entries(fields).map(([name, { read, schema, when }]) => ({
			name,
			when,
			read,
			schema: structuredClone(schema),
		}));

		const required = entries.filter(({ when }) => !when).map(({ name }) => name);

		const conditional = required.length !== entries.length;

		const schema: OpenApiSchema = {
			type: 'object',
			properties: Object.fromEntries(entries.map(({ name, schema }) => [name, schema])),
			required,
			additionalProperties: false,
		};

		// The snapshot has exactly one entry for each declared field and preserves its reader.
		const serialize = (source: T) =>
			Object.fromEntries(
				(conditional ? entries.filter(({ when }) => !when || when(source) === true) : entries).map(
					({ name, read }) => [name, read(source)],
				),
			) as {
				[Name in keyof Fields as 'when' extends keyof Fields[Name] ? never : Name]: ReturnType<
					Fields[Name]['read']
				>;
			} & {
				[Name in keyof Fields as 'when' extends keyof Fields[Name] ? Name : never]?: ReturnType<
					Fields[Name]['read']
				>;
			};

		const resource = Object.assign(serialize, { schema });

		Object.freeze(resource);

		return resource;
	};
}

/** The schema of one page: the serialized items and their page metadata. */
function paginatedResourceSchema(item: OpenApiSchema): OpenApiSchema {
	return {
		type: 'object',
		properties: {
			data: { type: 'array', items: item },
			meta: {
				type: 'object',
				properties: {
					page: { type: 'integer', minimum: 1 },
					per_page: { type: 'integer', minimum: 1 },
					total: { type: 'integer', minimum: 0 },
					last_page: { type: 'integer', minimum: 1 },
				},
				required: ['page', 'per_page', 'total', 'last_page'],
			},
		},
		required: ['data', 'meta'],
	};
}

function serializeDate(value: Date | string): string {
	return value instanceof Date ? value.toISOString() : value;
}

export { defineJsonResource, paginatedResourceSchema, serializeDate };

export { resourceAbilities } from '../auth/resourceAbilities';
