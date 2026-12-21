/** Class-level serialisation defaults, as declared on the model's attribute options. */
interface SerializationDefaults {
	readonly $hidden: readonly string[] | undefined;
	readonly $visible: readonly string[] | undefined;
	readonly $appends: readonly string[] | undefined;
}

/** Per-instance overrides from makeHidden/makeVisible/append, plus loaded relations. */
interface SerializationState {
	attributes(): object;
	readonly hidden: ReadonlySet<string>;
	readonly visible: readonly string[] | undefined;
	readonly revealed: ReadonlySet<string>;
	readonly appended: readonly string[];
	readonly relations: Readonly<Record<string, unknown>>;
	serializeRelatedModel(value: object): Record<string, unknown> | undefined;
}

function accessorName(key: string): string {
	const pascal = key.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());

	return `get${pascal.charAt(0).toUpperCase()}${pascal.slice(1)}Attribute`;
}

const serializing = new WeakSet<object>();

function duringSerialization<T>(value: object, read: () => T): T {
	if (serializing.has(value)) {
		throw new TypeError('Cannot serialize a cyclic model relationship.');
	}

	serializing.add(value);
	try {
		return read();
	} finally {
		serializing.delete(value);
	}
}

function serializeRelation(
	value: unknown,
	serializeRelatedModel: SerializationState['serializeRelatedModel'],
): unknown {
	if (Array.isArray(value)) {
		return duringSerialization(value, () =>
			value.map((child) => serializeRelation(child, serializeRelatedModel)),
		);
	}

	if (value !== null && typeof value === 'object') {
		const model = serializeRelatedModel(value);

		if (model !== undefined) {
			return model;
		}

		const prototype = Object.getPrototypeOf(value);

		if (prototype === Object.prototype || prototype === null) {
			return duringSerialization(value, () =>
				Object.fromEntries(
					Object.entries(value).map(([key, child]) => [
						key,
						serializeRelation(child, serializeRelatedModel),
					]),
				),
			);
		}

		if (!(value instanceof Date) && !(value instanceof Uint8Array)) {
			throw new TypeError(
				'Cannot serialize a model relationship containing an unsupported object.',
			);
		}
	}

	if (typeof value === 'function' || typeof value === 'symbol') {
		throw new TypeError('Cannot serialize a model relationship containing an unsupported value.');
	}

	return value;
}

/** Apply hidden/visible/appends rules and loaded relations to a model's attributes. */
function serializeModelAttributes(
	model: object,
	ModelClass: SerializationDefaults,
	state: SerializationState,
): Record<string, unknown> {
	const hidden = ModelClass.$hidden;

	const visible = state.visible ?? ModelClass.$visible;

	const includes = (key: string) =>
		!state.hidden.has(key) &&
		(state.revealed.has(key) ||
			(!hidden?.includes(key) && (!visible?.length || visible.includes(key))));

	const data: Record<string, unknown> = { ...state.attributes() };

	if (state.hidden.size || hidden?.length || visible?.length) {
		for (const key of Object.keys(data)) {
			if (!includes(key)) {
				delete data[key];
			}
		}
	}

	const appends = ModelClass.$appends;

	if (appends?.length || state.appended.length) {
		for (const key of new Set([...(appends ?? []), ...state.appended])) {
			if (!includes(key)) {
				continue;
			}

			const accessor: unknown = Reflect.get(model, accessorName(key));

			if (typeof accessor === 'function') {
				data[key] = accessor.call(model);
			}
		}
	}

	for (const [name, value] of Object.entries(state.relations)) {
		if (includes(name)) {
			Object.defineProperty(data, name, {
				value: serializeRelation(value, state.serializeRelatedModel),
				enumerable: true,
				configurable: true,
				writable: true,
			});
		}
	}

	return data;
}

function serializeModel(
	model: object,
	ModelClass: SerializationDefaults,
	state: SerializationState,
): Record<string, unknown> {
	return duringSerialization(model, () => serializeModelAttributes(model, ModelClass, state));
}

export { serializeModel };
