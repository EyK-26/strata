function serializeDate(value: Date | string): string {
	return value instanceof Date ? value.toISOString() : value;
}

function whenLoaded<T>(
	model: { loaded: (name: string) => unknown },
	relation: string,
	transform?: (value: unknown) => T,
): T | undefined | null {
	const value = model.loaded(relation);

	if (value === undefined) {
		return undefined;
	}

	if (value === null) {
		return null;
	}

	return transform ? transform(value) : (value as T);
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

	whenLoaded<TValue = unknown>(
		relation: string,
		transform?: (value: unknown) => TValue,
	): TValue | undefined | null {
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

		return whenLoaded(
			{ loaded: (name: string): unknown => loaded.call(resource, name) },
			relation,
			transform,
		);
	}

	toArray(): Record<string, unknown> {
		if (this.resource && typeof this.resource === 'object' && 'toArray' in this.resource) {
			return (this.resource as { toArray: () => Record<string, unknown> }).toArray();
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

export {
	JsonResource,
	ResourceCollection,
	serializeDate,
	toPaginatedResourceCollection,
	toResourceCollection,
	whenLoaded,
};
