import type { ApplicationConfig, ApplicationConfigValue } from '../contracts/application';

type DeepReadonly<T> = T extends object ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> } : T;

/**
 * Deep-copies and freezes acyclic plain data, throwing on anything else (accessors, class
 * instances, functions, undefined, symbols, sparse arrays). A successful copy is therefore
 * structurally identical to its input, so a typed input keeps its type, made deeply readonly.
 */
function copyApplicationConfig<T extends object | string | number | boolean | null>(
	value: T,
): DeepReadonly<T>;
/** Unknown input yields the plain-data union. */
function copyApplicationConfig(value: unknown): ApplicationConfigValue;
function copyApplicationConfig(value: unknown): ApplicationConfigValue {
	return copyPlainData(value, new Set<object>(), 'Application config');
}

/**
 * copyApplicationConfig() for another kind of data: `subject` (for example "Queue job payload")
 * starts every error message, so a rejected value is reported as what the caller passed.
 */
function copyPlainValue<T extends object | string | number | boolean | null>(
	value: T,
	subject: string,
): DeepReadonly<T>;
function copyPlainValue(value: unknown, subject: string): ApplicationConfigValue;
function copyPlainValue(value: unknown, subject: string): ApplicationConfigValue {
	return copyPlainData(value, new Set<object>(), subject);
}

/**
 * Object form of copyApplicationConfig() for callers that need an ApplicationConfig record
 * (for example a tenant attached to an execution). Arrays are rejected.
 */
function copyApplicationConfigObject(value: object): ApplicationConfig {
	if (Array.isArray(value)) {
		throw new TypeError('Application config must be a plain object.');
	}

	return copyPlainRecord(value, new Set<object>(), 'Application config');
}

function copyPlainData(
	value: unknown,
	ancestors: Set<object>,
	subject: string,
): ApplicationConfigValue {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') {
		return value;
	}

	if (typeof value === 'number' && Number.isFinite(value)) {
		return value;
	}

	if (typeof value !== 'object' || ancestors.has(value)) {
		throw new TypeError(
			`${subject} must contain acyclic plain data: strings, finite numbers, booleans, null, plain objects and arrays.`,
		);
	}

	// Bound recursion independently of the VM's current stack and instrumentation.
	if (ancestors.size >= 128) {
		throw new RangeError('Plain data exceeds 128 levels of nesting.');
	}

	return Array.isArray(value)
		? copyPlainArray(value, ancestors, subject)
		: copyPlainRecord(value, ancestors, subject);
}

function plainDescriptors(value: object, array: boolean, subject: string): PropertyDescriptorMap {
	const prototype = Object.getPrototypeOf(value);

	if (
		prototype !== (array ? Array.prototype : Object.prototype) &&
		!(prototype === null && !array)
	) {
		throw new TypeError(`${subject} must contain only plain objects and arrays.`);
	}

	if (Object.getOwnPropertySymbols(value).length > 0) {
		throw new TypeError(`${subject} cannot contain symbol keys.`);
	}

	const descriptors = Object.getOwnPropertyDescriptors(value);

	for (const [key, descriptor] of Object.entries(descriptors)) {
		if (!(array && key === 'length') && (!descriptor.enumerable || !('value' in descriptor))) {
			throw new TypeError(`${subject} cannot contain accessors or hidden properties.`);
		}
	}

	return descriptors;
}

function withAncestor<T>(value: object, ancestors: Set<object>, copy: () => T): T {
	ancestors.add(value);
	try {
		return copy();
	} finally {
		ancestors.delete(value);
	}
}

function copyPlainArray(
	value: readonly unknown[],
	ancestors: Set<object>,
	subject: string,
): readonly ApplicationConfigValue[] {
	const descriptors = plainDescriptors(value, true, subject);

	return withAncestor(value, ancestors, () => {
		// Every genuine array owns its nonconfigurable length data property.
		const length: unknown = descriptors.length?.value;

		if (typeof length !== 'number' || Object.keys(descriptors).length !== length + 1) {
			throw new TypeError(`${subject} arrays must be dense and have no extra properties.`);
		}

		const result: ApplicationConfigValue[] = [];

		for (let index = 0; index < length; index++) {
			const descriptor = descriptors[String(index)];

			if (!descriptor) {
				throw new TypeError(`${subject} arrays must be dense.`);
			}

			result.push(copyPlainData(descriptor.value, ancestors, subject));
		}

		return Object.freeze(result);
	});
}

function copyPlainRecord(
	value: object,
	ancestors: Set<object>,
	subject: string,
): { readonly [key: string]: ApplicationConfigValue } {
	const descriptors = plainDescriptors(value, false, subject);

	return withAncestor(value, ancestors, () => {
		const result: Record<string, ApplicationConfigValue> = {};

		for (const [key, descriptor] of Object.entries(descriptors)) {
			Object.defineProperty(result, key, {
				value: copyPlainData(descriptor.value, ancestors, subject),
				enumerable: true,
			});
		}

		return Object.freeze(result);
	});
}

export type { DeepReadonly };
export { copyApplicationConfig, copyApplicationConfigObject, copyPlainValue };
