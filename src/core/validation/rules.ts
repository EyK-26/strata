import { ValidationError } from '@getstrata/core/errors/http';

type ValidationRule = (
	field: string,
	value: unknown,
	payload: Record<string, unknown>,
) => string | undefined;

type ValidationSchema = Readonly<Record<string, readonly ValidationRule[]>>;

type RequiredValidationRule = ValidationRule & { readonly required: true };

type ValueKind = 'string' | 'integer' | 'enum';

type ValueValidationRule<TValue, TKind extends ValueKind> = ValidationRule & {
	readonly valueKind: TKind;
	readonly normalize: (value: unknown) => TValue | undefined;
};

type RuleValue<TRule> = TRule extends { readonly normalize: (value: unknown) => infer TValue }
	? Exclude<TValue, undefined>
	: unknown;

type FieldValue<TRules extends readonly ValidationRule[]> =
	Extract<TRules[number], { valueKind: 'enum' }> extends never
		? Extract<TRules[number], { valueKind: 'integer' }> extends never
			? RuleValue<Extract<TRules[number], { valueKind: 'string' }>> extends never
				? unknown
				: RuleValue<Extract<TRules[number], { valueKind: 'string' }>>
			: RuleValue<Extract<TRules[number], { valueKind: 'integer' }>>
		: RuleValue<Extract<TRules[number], { valueKind: 'enum' }>>;

type RequiredFields<TSchema extends ValidationSchema> = {
	[TField in keyof TSchema]: Extract<TSchema[TField][number], RequiredValidationRule> extends never
		? never
		: TField;
}[keyof TSchema];

type ValidatedObject<TSchema extends ValidationSchema> = {
	-readonly [TField in RequiredFields<TSchema>]: FieldValue<TSchema[TField]>;
} & {
	-readonly [TField in Exclude<keyof TSchema, RequiredFields<TSchema>>]?: FieldValue<
		TSchema[TField]
	>;
};

function valueRule<TValue, TKind extends ValueKind>(
	rule: ValidationRule,
	valueKind: TKind,
	normalize: (value: unknown) => TValue | undefined,
): ValueValidationRule<TValue, TKind> {
	return Object.assign(rule, { valueKind, normalize });
}

function normalizedString(value: unknown): string | undefined {
	return typeof value === 'string' ? value.trim() : undefined;
}

function required(): RequiredValidationRule {
	const rule: ValidationRule = (field, value) => {
		if (
			value === undefined ||
			value === null ||
			(typeof value === 'string' && value.trim() === '')
		) {
			return `"${field}" is required.`;
		}

		return undefined;
	};

	return Object.assign(rule, { required: true as const });
}

function stringRule(): ValueValidationRule<string, 'string'> {
	const rule: ValidationRule = (field, value) => {
		if (value === undefined || value === null) {
			return undefined;
		}

		if (typeof value !== 'string') {
			return `"${field}" must be a string.`;
		}

		// PostgreSQL text cannot store U+0000; refuse it here rather than as a database failure.
		if (value.includes('\0')) {
			return `"${field}" must not contain a NUL character.`;
		}

		return undefined;
	};

	return valueRule(rule, 'string', normalizedString);
}

function minLength(minimum: number): ValidationRule {
	return (field, value) => {
		if (typeof value !== 'string') {
			return undefined;
		}

		if (value.trim().length < minimum) {
			return `"${field}" must be at least ${minimum} characters.`;
		}

		return undefined;
	};
}

function maxLength(maximum: number): ValidationRule {
	return (field, value) => {
		if (typeof value !== 'string') {
			return undefined;
		}

		if (value.trim().length > maximum) {
			return `"${field}" must be at most ${maximum} characters.`;
		}

		return undefined;
	};
}

function pattern(expression: RegExp): ValidationRule {
	return (field, value) => {
		if (typeof value !== 'string') {
			return undefined;
		}

		if (!expression.test(value.trim())) {
			return `"${field}" has an invalid format.`;
		}

		return undefined;
	};
}

function enumRule<const TValue extends string>(
	allowedValues: readonly TValue[],
): ValueValidationRule<TValue, 'enum'> {
	const normalize = (value: unknown) =>
		typeof value === 'string'
			? allowedValues.find((allowed) => allowed === value.trim())
			: undefined;

	const rule: ValidationRule = (field, value) => {
		if (value === undefined || value === null) {
			return undefined;
		}

		return normalize(value) === undefined
			? `"${field}" must be one of: ${allowedValues.join(', ')}.`
			: undefined;
	};

	return valueRule(rule, 'enum', normalize);
}

function optional(): ValidationRule {
	return () => undefined;
}

interface IntegerValidationOptions {
	/** Default true coerces whole decimal form strings; false requires JSON numbers. */
	allowNumericStrings?: boolean;
}

function integerValue(value: unknown, options: IntegerValidationOptions): number | undefined {
	if (typeof value === 'number') {
		return Number.isSafeInteger(value) ? value : undefined;
	}

	if (
		options.allowNumericStrings !== false &&
		typeof value === 'string' &&
		/^[+-]?\d+$/.test(value.trim())
	) {
		const parsed = Number(value.trim());

		return Number.isSafeInteger(parsed) ? parsed : undefined;
	}

	return undefined;
}

function integerRule(
	options: IntegerValidationOptions = {},
): ValueValidationRule<number, 'integer'> {
	const rule: ValidationRule = (field, value) => {
		if (value === undefined || value === null || value === '') {
			return undefined;
		}

		if (integerValue(value, options) === undefined) {
			return `"${field}" must be an integer.`;
		}

		return undefined;
	};

	return valueRule(rule, 'integer', (value) => integerValue(value, options));
}

function emailRule(): ValueValidationRule<string, 'string'> {
	const rule: ValidationRule = (field, value) => {
		if (value === undefined || value === null) {
			return undefined;
		}

		if (typeof value !== 'string') {
			return `"${field}" must be a valid email address.`;
		}

		const normalized = value.trim();

		if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
			return `"${field}" must be a valid email address.`;
		}

		return undefined;
	};

	return valueRule(rule, 'string', normalizedString);
}

function confirmed(fieldName: string): ValidationRule {
	return (field, value, payload) => {
		const confirmationKey = `${fieldName}_confirmation`;

		const confirmation = payload[confirmationKey];

		if (value !== confirmation) {
			return `"${field}" confirmation does not match.`;
		}

		return undefined;
	};
}

function positiveIntegerRule(
	options: IntegerValidationOptions = {},
): ValueValidationRule<number, 'integer'> {
	const rule: ValidationRule = (field, value) => {
		if (value === undefined || value === null || value === '') {
			return undefined;
		}

		const parsed = integerValue(value, options);

		if (parsed === undefined || parsed <= 0) {
			return `"${field}" must be a positive integer.`;
		}

		return undefined;
	};

	return valueRule(rule, 'integer', (value) => integerValue(value, options));
}

function integerRange(
	minimum: number,
	maximum: number,
	options: IntegerValidationOptions = {},
): ValueValidationRule<number, 'integer'> {
	if (!Number.isSafeInteger(minimum) || !Number.isSafeInteger(maximum) || minimum > maximum) {
		throw new TypeError('Integer range bounds must be safe integers in ascending order.');
	}

	const rule: ValidationRule = (field, value) => {
		if (value === undefined || value === null || value === '') {
			return undefined;
		}

		const parsed = integerValue(value, options);

		if (parsed === undefined || parsed < minimum || parsed > maximum) {
			return `"${field}" must be an integer between ${minimum} and ${maximum}.`;
		}

		return undefined;
	};

	return valueRule(rule, 'integer', (value) => integerValue(value, options));
}

/** A decoded JSON object (not an array or null): string keys to arbitrary JSON values. */
function isJsonObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Strip undeclared fields and return normalized values inferred from the schema. */
function validateObject<const TSchema extends ValidationSchema>(
	payload: unknown,
	schema: TSchema,
): ValidatedObject<TSchema> {
	if (!isJsonObject(payload)) {
		throw new ValidationError('Request body must be a JSON object.');
	}

	const body = payload;

	const errors = new Map<string, string[]>();

	const output = new Map<string, unknown>();

	for (const [field, rules] of Object.entries(schema)) {
		const messages = rules
			.map((rule) => rule(field, body[field], body))
			.filter((message): message is string => message !== undefined);

		if (messages.length > 0) {
			errors.set(field, messages);
			continue;
		}

		if (field in body && body[field] !== undefined) {
			const rawValue = body[field];

			const transforms = rules.filter(
				(rule): rule is ValueValidationRule<unknown, ValueKind> =>
					'valueKind' in rule && 'normalize' in rule && typeof rule.normalize === 'function',
			);

			// Specific value rules refine a general string rule independently of array order.
			const transform =
				transforms.find((rule) => rule.valueKind === 'enum') ??
				transforms.find((rule) => rule.valueKind === 'integer') ??
				transforms.find((rule) => rule.valueKind === 'string');

			const value = transform
				? transform.normalize(rawValue)
				: typeof rawValue === 'string'
					? rawValue.trim()
					: rawValue;

			if (value !== undefined) {
				output.set(field, value);
			}
		}
	}

	if (errors.size > 0) {
		throw new ValidationError('The given data was invalid.', Object.fromEntries(errors));
	}

	return Object.fromEntries(output) as ValidatedObject<TSchema>;
}

export type { IntegerValidationOptions, ValidatedObject, ValidationRule, ValidationSchema };
export {
	confirmed,
	emailRule,
	enumRule,
	integerRange,
	integerRule,
	maxLength,
	minLength,
	optional,
	pattern,
	positiveIntegerRule,
	required,
	stringRule,
	validateObject,
};
