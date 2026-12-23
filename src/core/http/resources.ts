import type { OpenApiJson, OpenApiSchema } from '../openapi/registeredRoute';

import {
	paginatedResponse,
	type PaginatedResult,
	type PaginationQuery,
	parsePaginationQuery,
} from './pagination';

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

/** Describe the JSON produced by toPaginatedResourceCollection and paginatedResponse. */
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

/**
 * Read a loaded relation. Without a transform the relation's value is returned as loaded,
 * typed `unknown`: the relation name alone says nothing about its shape. Pass a transform to
 * produce a typed value; it is not called for an absent (`undefined`) or empty (`null`) relation.
 */
function whenLoaded(
	model: { loaded: (name: string) => unknown },
	relation: string,
	transform?: undefined,
): unknown;

function whenLoaded<T>(
	model: { loaded: (name: string) => unknown },
	relation: string,
	transform: (value: unknown) => T,
): T | undefined | null;

function whenLoaded(
	model: { loaded: (name: string) => unknown },
	relation: string,
	transform?: (value: unknown) => unknown,
): unknown {
	const value = model.loaded(relation);

	if (value === undefined) {
		return undefined;
	}

	if (value === null) {
		return null;
	}

	return transform ? transform(value) : value;
}

/** Copy a resource's own enumerable properties, exactly as object spread does for any value. */
function spreadRecord(value: NonNullable<unknown> | null | undefined): Record<string, unknown> {
	return { ...value };
}

class JsonResource<T = unknown> {
	static wrap: string | null = 'data';
	/** Typed `this.constructor`, so subclasses' static `wrap` overrides are read without a cast. */
	// biome-ignore lint/complexity/useLiteralKeys: a literal `constructor` key is rejected by TypeScript as a field name.
	declare readonly ['constructor']: typeof JsonResource;
	protected extra: Record<string, unknown> = {};

	constructor(protected readonly resource: T) {}

	static make<TResource>(resource: TResource): JsonResource<TResource> {
		return new JsonResource(resource);
	}

	static collection<TResource>(items: readonly TResource[]): ResourceCollection<TResource> {
		return new ResourceCollection(items);
	}

	additional(data: Record<string, unknown>): this {
		this.extra = { ...this.extra, ...data };

		return this;
	}

	when<TValue>(condition: boolean, value: TValue): TValue | undefined {
		return condition ? value : undefined;
	}

	/** See the standalone `whenLoaded`: untransformed relations are `unknown`. */
	whenLoaded(relation: string, transform?: undefined): unknown;

	whenLoaded<TValue>(
		relation: string,
		transform: (value: unknown) => TValue,
	): TValue | undefined | null;

	whenLoaded(relation: string, transform?: (value: unknown) => unknown): unknown {
		const resource: unknown = this.resource;

		if (
			(typeof resource !== 'object' && typeof resource !== 'function') ||
			resource === null ||
			!('loaded' in resource)
		) {
			return undefined;
		}

		const loaded = resource.loaded;

		if (typeof loaded !== 'function') {
			return undefined;
		}

		const model = { loaded: (name: string): unknown => loaded.call(resource, name) };

		return transform ? whenLoaded(model, relation, transform) : whenLoaded(model, relation);
	}

	toArray(): Record<string, unknown> {
		if (this.resource && typeof this.resource === 'object' && 'toArray' in this.resource) {
			if (typeof this.resource.toArray !== 'function') {
				throw new TypeError('Resource toArray must be a function.');
			}

			return this.resource.toArray();
		}

		return spreadRecord(this.resource);
	}

	toResponse(): Record<string, unknown> {
		const wrap = this.constructor.wrap;

		const payload = this.toArray();

		if (wrap === null) {
			return { ...payload, ...this.extra };
		}

		return { [wrap]: payload, ...this.extra };
	}
}

class ResourceCollection<T> extends JsonResource<readonly T[]> {
	override toArray(): Record<string, unknown> {
		const items = this.resource.map((item) =>
			item instanceof JsonResource ? item.toArray() : spreadRecord(item),
		);

		const wrap = this.constructor.wrap;

		if (wrap === null) {
			return { data: items };
		}

		return { [wrap]: items };
	}

	override toResponse(): Record<string, unknown> {
		return { ...this.toArray(), ...this.extra };
	}
}

function toResourceCollection<TInput, TOutput>(
	items: readonly TInput[],
	transformer: (item: TInput) => TOutput,
): TOutput[] {
	return items.map(transformer);
}

function toPaginatedResourceCollection<TInput, TOutput, TMeta extends object>(
	items: readonly TInput[],
	meta: TMeta,
	transformer: (item: TInput) => TOutput,
): { data: TOutput[]; meta: TMeta } {
	return {
		data: toResourceCollection(items, transformer),
		meta,
	};
}

/** Paginate a scoped query using the request and serialize each item into the response. */
async function paginateResource<T>(
	request: Request,
	query: { paginate(options: PaginationQuery): Promise<PaginatedResult<T>> },
	project: (item: NoInfer<T>) => OpenApiJson,
	init?: ResponseInit,
): Promise<Response> {
	const { data, meta } = await query.paginate(parsePaginationQuery(request));

	return paginatedResponse(toResourceCollection(data, project), meta, init);
}

export {
	defineJsonResource,
	JsonResource,
	paginateResource,
	paginatedResourceSchema,
	ResourceCollection,
	serializeDate,
	toPaginatedResourceCollection,
	toResourceCollection,
	whenLoaded,
};

export { resourceAbilities } from '../auth/resourceAbilities';
export { resourceController } from './resourceController';
