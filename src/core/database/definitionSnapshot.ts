import type { TableDefinition } from './table';

function fields(input: unknown): Record<string, unknown> {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new TypeError('Invalid database definition.');
	}

	const prototype = Object.getPrototypeOf(input);

	if (prototype !== Object.prototype && prototype !== null) {
		throw new TypeError('Metadata must be a plain record.');
	}

	const copied: Record<string, unknown> = {};

	for (const key of Reflect.ownKeys(input)) {
		if (typeof key !== 'string') {
			throw new TypeError('Invalid database definition field.');
		}

		const d = Object.getOwnPropertyDescriptor(input, key);

		if (!d || !('value' in d)) {
			throw new TypeError('Database metadata accessors are unsupported.');
		}

		copied[key] = d.value;
	}

	return copied;
}

function array<T>(value: readonly T[]): T[] {
	if (!Array.isArray(value)) {
		throw new TypeError('Metadata requires an array.');
	}

	const result: T[] = [];

	for (let index = 0; index < value.length; index++) {
		const d = Object.getOwnPropertyDescriptor(value, String(index));

		if (!d || !('value' in d)) {
			throw new TypeError('Metadata array accessors and holes are unsupported.');
		}

		result.push(d.value);
	}

	return result;
}

function text(value: unknown): asserts value is string {
	if (typeof value !== 'string' || !value.trim()) {
		throw new TypeError('Definition name must be nonempty.');
	}
}

/** Typed {@link fields}: the copy holds exactly the input's own string-keyed data values. */
function snapshotFields<T extends object>(input: T): T {
	return fields(input) as T;
}

// Only immutable snapshots produced here can skip metadata validation.
const snapshots = new WeakSet<object>();

function snapshotTable<R, K extends keyof R & string>(
	table: TableDefinition<R, K>,
): TableDefinition<R, K> {
	if (snapshots.has(table)) {
		return table;
	}

	const v = snapshotFields(table);

	const columns = array(v.columns);

	text(v.name);
	text(v.primaryKey);

	if (!columns.every((c) => typeof c === 'string') || !columns.includes(v.primaryKey)) {
		throw new TypeError('Invalid table columns.');
	}

	const snapshot = Object.freeze({
		...v,
		columns: Object.freeze(columns),
		...(v.defaultOrderBy === undefined
			? {}
			: {
					defaultOrderBy: Array.isArray(v.defaultOrderBy)
						? freezeArray(array(v.defaultOrderBy).map((o) => Object.freeze(snapshotFields(o))))
						: Object.freeze(snapshotFields(v.defaultOrderBy)),
				}),
		...(typeof v.softDeletes === 'object' && v.softDeletes !== null
			? { softDeletes: Object.freeze(snapshotFields(v.softDeletes)) }
			: {}),
	});

	snapshots.add(snapshot);

	return snapshot;
}

/** Freezes in place and keeps the mutable element type that table metadata declares. */
function freezeArray<T>(values: T[]): T[] {
	Object.freeze(values);

	return values;
}

export { array, fields, snapshotTable, text };
