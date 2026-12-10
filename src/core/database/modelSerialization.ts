import type { LoadedAttributes } from './modelAttributes.ts';

/** Class-level serialisation defaults, as declared on the model's attribute options. */
interface SerializationDefaults {
	readonly $hidden: readonly string[] | undefined;
	readonly $visible: readonly string[] | undefined;
	readonly $appends: readonly string[] | undefined;
}

/** Per-instance overrides from makeHidden/makeVisible/append, plus loaded relations. */
interface SerializationState {
	attributes(): LoadedAttributes;
	readonly hidden: readonly string[];
	readonly visible: readonly string[] | undefined;
	readonly appended: readonly string[];
	readonly relations: Readonly<Record<string, unknown>>;
}

function accessorName(key: string): string {
	const pascal = key.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());

	return `get${pascal.charAt(0).toUpperCase()}${pascal.slice(1)}Attribute`;
}

/** Apply hidden/visible/appends rules and loaded relations to a model's attributes. */
function serializeModel(
	model: object,
	ModelClass: SerializationDefaults,
	state: SerializationState,
): Record<string, unknown> {
	const hidden = new Set([...(ModelClass.$hidden ?? []), ...state.hidden]);

	const visible = state.visible ?? ModelClass.$visible;

	const data: Record<string, unknown> = { ...state.attributes() };

	if (visible && visible.length > 0) {
		for (const key of Object.keys(data)) {
			if (!visible.includes(key)) {
				delete data[key];
			}
		}
	}

	for (const key of hidden) {
		delete data[key];
	}

	for (const key of [...(ModelClass.$appends ?? []), ...state.appended]) {
		const accessor: unknown = Reflect.get(model, accessorName(key));

		if (typeof accessor === 'function') {
			data[key] = accessor.call(model);
		}
	}

	for (const [name, value] of Object.entries(state.relations)) {
		if (
			!hidden.has(name) &&
			(!visible || visible.includes(name) || state.appended.includes(name))
		) {
			data[name] = value;
		}
	}

	return data;
}

export { serializeModel };
