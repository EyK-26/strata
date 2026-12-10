import { assertDefinition } from '@getstrata/core/database/definitions';

/**
 * Detach an admitted terminal plan before hooks or SQL can yield. Only containers
 * and supported database values are copied; explicit services/callbacks retain
 * identity and are checked by the owning binding before use.
 *
 * The copy mirrors the input's structure (same arrays, maps, plain-object keys and
 * value kinds), so it is returned under the input's type. The one exception is an
 * `opaque` mapping, whose callers substitute values and restore them before use.
 */
function snapshotQueryPlan<T>(
	value: T,
	seen = new Map<object, unknown>(),
	opaque?: (value: object) => unknown,
): T {
	return copyPlanValue(value, seen, opaque) as T;
}

function copyPlanValue(
	value: unknown,
	seen: Map<object, unknown>,
	opaque: ((value: object) => unknown) | undefined,
): unknown {
	if (value === null || typeof value !== 'object') {
		return value;
	}

	if (opaque) {
		const mapped = opaque(value);

		if (mapped !== value) {
			return mapped;
		}
	}

	const kind = Object.getOwnPropertyDescriptor(value, 'kind')?.value;

	if (kind === 'repository' || kind === 'model') {
		try {
			assertDefinition(value, kind);

			return value;
		} catch {
			/* Ordinary row data. */
		}
	}

	const previous = seen.get(value);

	if (previous !== undefined) {
		return previous;
	}

	if (value instanceof Date) {
		return new Date(value.getTime());
	}

	if (Buffer.isBuffer(value)) {
		return Buffer.from(value);
	}

	if (Array.isArray(value)) {
		const copy: unknown[] = [];

		seen.set(value, copy);
		for (const entry of value) {
			copy.push(copyPlanValue(entry, seen, opaque));
		}

		return copy;
	}

	if (value instanceof Map) {
		const copy = new Map();

		seen.set(value, copy);
		for (const [key, entry] of value) {
			copy.set(key, copyPlanValue(entry, seen, opaque));
		}

		return copy;
	}

	const prototype = Object.getPrototypeOf(value);

	if (prototype !== Object.prototype && prototype !== null) {
		return value;
	}

	const copy: object = Object.create(prototype);

	seen.set(value, copy);
	for (const key of Reflect.ownKeys(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);

		if (!descriptor?.enumerable) {
			continue;
		}

		if (!('value' in descriptor)) {
			throw new TypeError('Query plans cannot contain accessors.');
		}

		Object.defineProperty(copy, key, {
			value: copyPlanValue(descriptor.value, seen, opaque),
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}

	return copy;
}

export { snapshotQueryPlan };
