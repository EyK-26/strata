/** Attribute transformations have no model registry or query dependency. */
import { isDeepStrictEqual } from 'node:util';

import { hashPassword } from '../auth/password.ts';
import { ISO_DATE, ISO_DATE_TIME } from '../validation/rules.ts';

type CastType =
	'date' | 'datetime' | 'json' | 'json-text' | 'bool' | 'boolean' | 'integer' | 'int' | 'hashed';

type LoadedAttributes = Record<string, unknown>;

type ModelCasts = Partial<Record<string, CastType>>;

/** Clones each own attribute, so the snapshot keeps the input record's keys and value types. */
function snapshotAttributes<T extends object>(values: T): T;
function snapshotAttributes(values: object): LoadedAttributes {
	const entries: [string, unknown][] = Object.entries(values);

	for (const entry of entries) {
		const value = entry[1];

		if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
			entry[1] = Buffer.isBuffer(value)
				? Buffer.from(value)
				: value instanceof Date
					? new Date(Date.prototype.getTime.call(value))
					: structuredClone(value);
		}
	}

	return Object.fromEntries(entries);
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

const BCRYPT_HASH_PATTERN =
	/^\$2[aby]\$(?:0[4-9]|[12]\d|3[01])\$[./A-Za-z0-9]{21}[.Oeu][./A-Za-z0-9]{30}[.CGKOSWaeimquy26]$/;

const ARGON_HASH_PATTERN =
	/^\$argon2(?:id|i|d)\$(?:v=(16|19)\$)?m=([1-9]\d*),t=([1-9]\d*),p=([1-9]\d*)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

function isEncodedHashPart(value: string | undefined, minimumBytes: number): boolean {
	const decoded = Buffer.from(value ?? '', 'base64');

	return decoded.length >= minimumBytes && decoded.toString('base64').replace(/=+$/, '') === value;
}

function isAlreadyHashed(value: string): boolean {
	if (BCRYPT_HASH_PATTERN.test(value)) {
		return true;
	}

	const match = ARGON_HASH_PATTERN.exec(value);

	if (!match) {
		return false;
	}

	const memory = Number(match[2]);

	const time = Number(match[3]);

	const parallelism = Number(match[4]);

	return (
		Number.isSafeInteger(memory) &&
		memory <= 0xffff_ffff &&
		Number.isSafeInteger(time) &&
		time <= 0xffff_ffff &&
		Number.isSafeInteger(parallelism) &&
		parallelism <= 0xff_ffff &&
		memory >= 8 * parallelism &&
		isEncodedHashPart(match[5], 8) &&
		isEncodedHashPart(match[6], 4)
	);
}

async function hashCastValue(value: unknown): Promise<unknown> {
	if (value === null || value === undefined) {
		return value;
	}

	const plain = String(value);

	if (isAlreadyHashed(plain)) {
		return plain;
	}

	return await hashPassword(plain);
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

/** A date string becomes a `Date` when it is assigned, so a model reads one before it is saved. */
function hydrateDates<T extends object>(values: T, casts: ModelCasts): T;
function hydrateDates(values: object, casts: ModelCasts): LoadedAttributes {
	return Object.fromEntries(
		Object.entries(values).map(([key, value]) => {
			const cast = casts[key];

			return [key, cast === 'date' || cast === 'datetime' ? assignedDate(value, cast, key) : value];
		}),
	);
}

function filterMassAssignable<T extends object>(
	fillable: readonly string[] | undefined,
	guarded: readonly string[] | true | undefined,
	input: T,
): Partial<T> & LoadedAttributes;
function filterMassAssignable(
	fillable: readonly string[] | undefined,
	guarded: readonly string[] | true | undefined,
	input: object,
): LoadedAttributes {
	if (fillable === undefined && guarded === undefined && Object.keys(input).length > 0) {
		throw new Error(
			'Mass assignment is not configured for this model. Declare static $fillable = [...] to allow specific columns, or static $guarded = [] to allow all of them.',
		);
	}

	const resolvedGuarded = guarded ?? true;

	if (fillable && fillable.length > 0) {
		const allowed = new Set(fillable);

		return Object.fromEntries(Object.entries(input).filter(([key]) => allowed.has(key)));
	}

	if (resolvedGuarded === true || resolvedGuarded.includes('*')) {
		return {};
	}

	const blocked = new Set(resolvedGuarded);

	return Object.fromEntries(Object.entries(input).filter(([key]) => !blocked.has(key)));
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

function applyTimestampsOnCreate(
	columns: readonly string[],
	values: LoadedAttributes,
	enabled: boolean,
): LoadedAttributes {
	if (!enabled) {
		return values;
	}

	const now = new Date();

	const result = { ...values };

	if (columns.includes('created_at')) {
		result.created_at = now;
	}

	if (columns.includes('updated_at')) {
		result.updated_at = now;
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
	changedAttributes,
	dehydrateValue,
	filterMassAssignable,
	hydrateDates,
	hydrateValue,
	snapshotAttributes,
};
