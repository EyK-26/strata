import type { ValidationRule } from './rules';

export function isJsonObject(value: unknown): value is Record<string, unknown> {
	return (
		value !== null &&
		typeof value === 'object' &&
		!Array.isArray(value) &&
		(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
	);
}

type Condition = (payload: Readonly<Record<string, unknown>>) => boolean;

function sibling(payload: Readonly<Record<string, unknown>>, field: string) {
	return Object.hasOwn(payload, field) ? payload[field] : undefined;
}

function blank(value: unknown) {
	return (
		value == null ||
		(typeof value === 'string' && !value.trim()) ||
		(Array.isArray(value) && value.length === 0)
	);
}

function conditional(condition: Condition): ValidationRule {
	return (field, value, payload) =>
		condition(payload) && blank(value) ? `"${field}" is required.` : undefined;
}

export function requiredIf(other: string, expected: unknown) {
	return conditional((payload) => sibling(payload, other) === expected);
}

export function requiredUnless(other: string, expected: unknown) {
	return conditional((payload) => sibling(payload, other) !== expected);
}

export function requiredWith(other: string, ...others: string[]) {
	const keys = [other, ...others];

	return conditional((payload) => keys.some((key) => !blank(sibling(payload, key))));
}

export function prohibitedIf(other: string, expected: unknown): ValidationRule {
	return (field, value, payload) =>
		sibling(payload, other) === expected && value !== undefined
			? `"${field}" is prohibited.`
			: undefined;
}

export function same(other: string): ValidationRule {
	return (field, value, payload) =>
		value !== undefined && value !== sibling(payload, other)
			? `"${field}" must match "${other}".`
			: undefined;
}

export function different(other: string): ValidationRule {
	return (field, value, payload) =>
		value !== undefined && value === sibling(payload, other)
			? `"${field}" must differ from "${other}".`
			: undefined;
}

export function distinct(key?: string): ValidationRule {
	return (field, value) => {
		if (value === undefined) {
			return;
		}

		const seen = new Set<unknown>();

		if (Array.isArray(value)) {
			for (const item of value) {
				const part: unknown =
					key === undefined
						? item
						: isJsonObject(item)
							? Object.getOwnPropertyDescriptor(item, key)?.value
							: undefined;

				if (
					(typeof part !== 'string' && typeof part !== 'number' && typeof part !== 'boolean') ||
					seen.has(part)
				) {
					return `"${field}" must contain distinct values.`;
				}

				seen.add(part);
			}

			return;
		}

		return `"${field}" must be an array.`;
	};
}

function isoDay(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		/^\d{4}-\d{2}-\d{2}$/.test(value) &&
		Number.isFinite(Date.parse(value)) &&
		new Date(value).toISOString().startsWith(value)
	);
}

function compareDate(direction: 'before' | 'after', other: string): ValidationRule {
	return (field, value, payload) => {
		if (value === undefined) {
			return;
		}

		const date = isoDay(other) ? other : sibling(payload, other);

		if (
			!isoDay(date) ||
			!isoDay(value) ||
			!(direction === 'before' ? value < date : value > date)
		) {
			return `"${field}" must be ${direction} "${other}".`;
		}
	};
}

export function before(other: string) {
	return compareDate('before', other);
}

export function after(other: string) {
	return compareDate('after', other);
}

// Compare the canonical decimal representations rather than rounding a binary quotient.
function scaled(value: number | string) {
	const [mantissa = '', exp = '0'] = String(value).split('e');

	const [whole = '', fraction = ''] = mantissa.split('.');

	return { units: BigInt(whole + fraction), scale: Number(exp) - fraction.length };
}

export function multipleOf(step: number): ValidationRule {
	if (!Number.isFinite(step) || step <= 0) {
		throw new RangeError('Expected a positive finite step.');
	}

	const divisor = scaled(step);

	const rule: ValidationRule = (field, value) => {
		if (value === undefined) {
			return;
		}

		if (
			(typeof value === 'number' && Number.isFinite(value)) ||
			(typeof value === 'string' && value.length <= 1000 && /^[+-]?\d+(?:\.\d+)?$/.test(value))
		) {
			const current = scaled(value);

			const shift = current.scale - divisor.scale;

			if (
				(current.units * 10n ** BigInt(Math.max(0, shift))) %
					(divisor.units * 10n ** BigInt(Math.max(0, -shift))) ===
				0n
			) {
				return;
			}
		}

		return `"${field}" must be a multiple of ${step}.`;
	};

	return Object.assign(rule, { schema: { multipleOf: step } });
}
