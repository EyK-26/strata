import { assertDefinition } from '@getstrata/core/database/definitions';

/**
 * Detach an admitted terminal plan before hooks or SQL can yield. Only containers
 * and supported database values are copied; explicit services/callbacks retain
 * identity and are checked by the owning binding before use.
 *
 * The copy mirrors the input's structure (same arrays, maps, plain-object keys and
 * value kinds), so it is returned under the input's type.
 */
function snapshotQueryPlan<T>(value: T): T {
	return copyPlanValue(value, new Map()) as T;
}

function copyPlanValue(value: unknown, seen: Map<object, unknown>): unknown {
	if (value === null || typeof value !== 'object') {
		return value;
	}

	const kind = Object.getOwnPropertyDescriptor(value, 'kind')?.value;

	if (kind === 'model') {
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
			copy.push(copyPlanValue(entry, seen));
		}

		return copy;
	}

	if (value instanceof Map) {
		const copy = new Map();

		seen.set(value, copy);
		for (const [key, entry] of value) {
			copy.set(key, copyPlanValue(entry, seen));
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
			value: copyPlanValue(descriptor.value, seen),
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}

	return copy;
}

export { snapshotQueryPlan };
