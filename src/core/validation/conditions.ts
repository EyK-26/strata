import { frameworkText, visitorText } from '../language/language';

import { instant } from './dates';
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
	return (value, field, payload) =>
		condition(payload) && blank(value)
			? frameworkText('":field" is required.', { field })
			: undefined;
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
	return (value, field, payload) =>
		sibling(payload, other) === expected && value !== undefined
			? frameworkText('":field" is prohibited.', { field })
			: undefined;
}

export function same(other: string): ValidationRule {
	return (value, field, payload) =>
		value !== undefined && value !== sibling(payload, other)
			? frameworkText('":field" must match ":other".', { field, other: visitorText(other) })
			: undefined;
}

export function different(other: string): ValidationRule {
	return (value, field, payload) =>
		value !== undefined && value === sibling(payload, other)
			? frameworkText('":field" must differ from ":other".', { field, other: visitorText(other) })
			: undefined;
}

export function distinct(key?: string): ValidationRule {
	return (value, field) => {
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
					return frameworkText('":field" must contain distinct values.', { field });
				}

				seen.add(part);
			}

			return;
		}

		return frameworkText('":field" must be an array.', { field });
	};
}

function compareDate(direction: 'before' | 'after', other: string): ValidationRule {
	const bound = instant(other);

	// Text that starts with a year is a bound, not the name of a field.
	if (bound === undefined && /^\s*\d{4}-/.test(other)) {
		throw new RangeError('Expected a date, or a date and time with a time zone.');
	}

	return (value, field, payload) => {
		if (value === undefined) {
			return;
		}

		const moment = instant(value);

		const limit = bound ?? instant(sibling(payload, other));

		// Another field that states no moment has nothing to compare with; its own rules speak.
		if (
			moment !== undefined &&
			(limit === undefined || (direction === 'before' ? moment < limit : moment > limit))
		) {
			return;
		}

		const values = { field, other: visitorText(other) };

		return direction === 'before'
			? frameworkText('":field" must be before ":other".', values)
			: frameworkText('":field" must be after ":other".', values);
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

	const rule: ValidationRule = (value, field) => {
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

		return frameworkText('":field" must be a multiple of :step.', { field, step });
	};

	return Object.assign(rule, { schema: { multipleOf: step } });
}
