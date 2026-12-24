/** A declaration keeps its own frozen copy of what it was given. */
function isPlain(value: unknown): value is object {
	if (typeof value !== 'object' || value === null) {
		return false;
	}

	const prototype = Object.getPrototypeOf(value);

	return prototype === Object.prototype || prototype === null;
}

/**
 * Arrays and plain objects are copied and frozen all the way down, so nothing changes a rule
 * after the declaration function returned. Functions, classes and instances are kept as given.
 */
function snapshot<Value>(value: Value): Value;
function snapshot(value: unknown, copies = new Map<object, object>()): unknown {
	if (!Array.isArray(value) && !isPlain(value)) {
		return value;
	}

	const made = copies.get(value);

	if (made) {
		return made;
	}

	const copy: object = Array.isArray(value)
		? new Array(value.length)
		: Object.create(Object.getPrototypeOf(value));

	copies.set(value, copy);

	for (const key of Reflect.ownKeys(value)) {
		if (key === 'length' && Array.isArray(value)) {
			continue;
		}

		Object.defineProperty(copy, key, {
			enumerable: Object.prototype.propertyIsEnumerable.call(value, key),
			value: Reflect.apply(snapshot, undefined, [Reflect.get(value, key), copies]),
		});
	}

	return Object.freeze(copy);
}

export { isPlain, snapshot };
