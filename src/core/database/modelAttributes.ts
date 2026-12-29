/** Attribute transformations have no model registry or query dependency. */
import { isDeepStrictEqual } from 'node:util';

import { hashPassword } from '../auth/password.ts';
import { ISO_DATE, ISO_DATE_TIME } from '../validation/dates.ts';

type CastType =
	'date' | 'datetime' | 'json' | 'json-text' | 'bool' | 'boolean' | 'integer' | 'int' | 'hashed';

type LoadedAttributes = Record<string, unknown>;

type ModelCasts = Partial<Record<string, CastType>>;

/** Clones each own attribute, so the snapshot keeps the input record's keys and value types. */
function snapshotAttributes<T extends object>(values: T): T;
function snapshotAttributes(values: object): LoadedAttributes {
	const copy: LoadedAttributes = { ...values };

	for (const key in copy) {
		const value = copy[key];

		if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
			copy[key] = Buffer.isBuffer(value)
				? Buffer.from(value)
				: value instanceof Date
					? new Date(Date.prototype.getTime.call(value))
					: structuredClone(value);
		}
	}

	return copy;
}

function changedAttributes(values: object, original: object): LoadedAttributes {
	const changed: LoadedAttributes = Object.create(null);

	for (const [key, value] of Object.entries(values)) {
		if (!Object.hasOwn(original, key) || !isDeepStrictEqual(value, Reflect.get(original, key))) {
			changed[key] = value;
		}
	}

	return changed;
}

async function hashCastValue(value: unknown): Promise<unknown> {
	if (value === null || value === undefined) {
		return value;
	}

	// Always hashes: text shaped like a hash is a password like any other.
	return await hashPassword(String(value));
}

function hydrateValue(value: unknown, cast: CastType): unknown {
	if (value === null || value === undefined) {
		return value;
	}

	switch (cast) {
		case 'date':
		case 'datetime':
			return value instanceof Date ? value : new Date(String(value));
		case 'json':
			return value;
		case 'json-text':
			return typeof value === 'string' ? JSON.parse(value) : value;
		case 'bool':
		case 'boolean':
			return value === true || value === 1 || value === '1' || value === 'true';
		case 'integer':
		case 'int':
			return value === '' ? null : Number(value);
		case 'hashed':
			return value;
		default:
			return value;
	}
}

/**
 * What the application assigns to a `date` or `timestamp` field: a `Date`, or a string in the
 * form the validation rule of that name accepts. A value read from the database is hydrated.
 */
function assignedDate(value: unknown, cast: 'date' | 'datetime', field: string): unknown {
	if (value === null || value === undefined || value instanceof Date) {
		return value;
	}

	const form = cast === 'date' ? ISO_DATE : ISO_DATE_TIME;

	const text = form.parse(value);

	if (text === undefined) {
		throw new TypeError(`"${field}" must be a Date or ${form.description}.`);
	}

	return new Date(text);
}

function dehydrateValue(value: unknown, cast: 'hashed'): Promise<unknown>;
function dehydrateValue(value: unknown, cast: Exclude<CastType, 'hashed'>, field?: string): unknown;
function dehydrateValue(value: unknown, cast: CastType, field?: string): unknown;
function dehydrateValue(value: unknown, cast: CastType, field: string = cast): unknown {
	if (cast === 'hashed') {
		return hashCastValue(value);
	}

	if (value === null || value === undefined) {
		return value;
	}

	switch (cast) {
		case 'date':
		case 'datetime':
			return assignedDate(value, cast, field);
		case 'json':
			// Bun SQL encodes native JSON/JSONB parameters, including scalar strings.
			return value;
		case 'json-text':
			return JSON.stringify(value);
		case 'bool':
		case 'boolean':
			return Boolean(value);
		case 'integer':
		case 'int':
			return value === '' ? null : Number(value);
		default:
			return value;
	}
}

/**
 * What assigning `values` changes. An `undefined` value was not given, so it changes nothing. A
 * date string becomes a `Date`, so a model reads one before it is saved.
 */
function assignedValues<T extends object>(values: T, casts?: ModelCasts): T;
function assignedValues(values: object, casts: ModelCasts = {}): LoadedAttributes {
	return Object.fromEntries(
		Object.entries(values)
			.filter(([, value]) => value !== undefined)
			.map(([key, value]) => {
				const cast = casts[key];

				return [
					key,
					cast === 'date' || cast === 'datetime' ? assignedDate(value, cast, key) : value,
				];
			}),
	);
}

/** What a model says about the fields that calls taking values may write. */
type AssignmentRules = Readonly<{
	name: string;
	$fillable?: readonly string[] | undefined;
	$guarded?: readonly string[] | true | undefined;
}>;

function declaresAssignment({ $fillable, $guarded }: AssignmentRules): boolean {
	return $fillable !== undefined || $guarded !== undefined;
}

/** A `$fillable` that lists something decides alone; otherwise `$guarded` does. */
function isMassAssignable({ $fillable, $guarded = true }: AssignmentRules, field: string): boolean {
	if ($fillable?.length) {
		return $fillable.includes(field);
	}

	return $guarded !== true && !$guarded.includes('*') && !$guarded.includes(field);
}

/** The log of a production application keeps the code of an error and hides its message. */
function massAssignmentError(message: string): TypeError {
	return Object.assign(new TypeError(message), { code: 'MASS_ASSIGNMENT' });
}

/**
 * The values of `input` that are given, which `undefined` is not. Throws rather than leave one
 * out that the model does not let a call assign. Every call that takes values asks before
 * it waits, so that the stack of a refusal names the line of the application.
 */
function assignableValues<T extends object>(
	model: AssignmentRules,
	input: T,
): Partial<T> & LoadedAttributes;
function assignableValues(model: AssignmentRules, input: object): LoadedAttributes {
	const given = Object.entries(input).filter(([, value]) => value !== undefined);

	if (given.length > 0 && !declaresAssignment(model)) {
		throw massAssignmentError(
			`Mass assignment is not configured for ${model.name}. Declare static $fillable = [...] to allow specific columns, or static $guarded = [] to allow all of them.`,
		);
	}

	const refused = given.map(([key]) => key).filter((key) => !isMassAssignable(model, key));

	if (refused.length > 0) {
		const fields = refused.map((field) => `"${field}"`).join(', ');

		const list =
			model.$fillable?.length || model.$guarded === undefined
				? '$fillable does not list'
				: '$guarded refuses';

		const them = refused.length > 1 ? 'them' : 'it';

		throw massAssignmentError(`Cannot assign ${fields} to ${model.name}: static ${list} ${them}.`);
	}

	return Object.fromEntries(given);
}

function applyCasts(
	values: LoadedAttributes,
	casts: ModelCasts,
	direction: 'hydrate',
): LoadedAttributes;
function applyCasts(
	values: LoadedAttributes,
	casts: ModelCasts,
	direction: 'dehydrate',
): Promise<LoadedAttributes>;
function applyCasts(
	values: LoadedAttributes,
	casts: ModelCasts,
	direction: 'hydrate' | 'dehydrate',
): LoadedAttributes | Promise<LoadedAttributes>;
function applyCasts(
	values: LoadedAttributes,
	casts: ModelCasts,
	direction: 'hydrate' | 'dehydrate',
): LoadedAttributes | Promise<LoadedAttributes> {
	const entries = Object.entries(casts);

	if (entries.length === 0) {
		return direction === 'hydrate' ? values : Promise.resolve(values);
	}

	const result = { ...values };

	if (direction === 'hydrate') {
		for (const [key, cast] of entries) {
			if (key in result && cast) {
				result[key] = hydrateValue(result[key], cast);
			}
		}

		return result;
	}

	return (async () => {
		const hashes: Array<Promise<void>> = [];

		for (const [key, cast] of entries) {
			if (!(key in result) || !cast) {
				continue;
			}

			if (cast === 'hashed') {
				const current = result[key];

				hashes.push(
					hashCastValue(current).then((hashed) => {
						result[key] = hashed;
					}),
				);
				continue;
			}

			result[key] = dehydrateValue(result[key], cast, key);
		}

		await Promise.all(hashes);

		return result;
	})();
}

/**
 * A time the application gives is stored. One in `loaded` is of the row a deleted record was
 * loaded from, not of the row that saving the record inserts.
 */
function applyTimestampsOnCreate(
	columns: readonly string[],
	values: LoadedAttributes,
	enabled: boolean,
	loaded: LoadedAttributes = {},
): LoadedAttributes {
	if (!enabled) {
		return values;
	}

	const now = new Date();

	const result = { ...values };

	for (const column of ['created_at', 'updated_at']) {
		const given = result[column] ?? null;

		if (columns.includes(column) && (given === null || isDeepStrictEqual(given, loaded[column]))) {
			result[column] = now;
		}
	}

	return result;
}

function applyTimestampsOnUpdate(
	columns: readonly string[],
	values: LoadedAttributes,
	enabled: boolean,
): LoadedAttributes {
	if (!enabled) {
		return values;
	}

	const result = { ...values };

	if (columns.includes('updated_at')) {
		result.updated_at = new Date();
	}

	return result;
}

export type { CastType, LoadedAttributes, ModelCasts };
export {
	applyCasts,
	applyTimestampsOnCreate,
	applyTimestampsOnUpdate,
	assignableValues,
	assignedValues,
	changedAttributes,
	declaresAssignment,
	dehydrateValue,
	hydrateValue,
	isMassAssignable,
	snapshotAttributes,
};
