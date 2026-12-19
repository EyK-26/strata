import { ValidationError } from '@getstrata/core/errors/http';

import type { OpenApiJson, OpenApiSchema } from '../openapi/registeredRoute';

type RuleSchema = Exclude<OpenApiSchema, boolean>;

type ValidationRule = ((
	field: string,
	value: unknown,
	payload: Record<string, unknown>,
) => string | undefined) & { readonly schema?: RuleSchema };

type FieldRules =
	readonly ValidationRule[] | Readonly<{ label: string; rules: readonly ValidationRule[] }>;

type ValidationSchema = Readonly<Record<string, FieldRules>>;

type RulesFor<TField extends FieldRules> = TField extends {
	readonly rules: infer TRules extends readonly ValidationRule[];
}
	? TRules
	: Extract<TField, readonly ValidationRule[]>;

type RequiredValidationRule = ValidationRule & { readonly required: true };

type ValueKind = 'string' | 'integer' | 'enum' | 'boolean' | 'number' | 'array' | 'object';

type DefaultedValidationRule<T> = ValidationRule & { readonly defaultValue: T };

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
			? Extract<TRules[number], { valueKind: ValueKind }> extends never
				? Extract<TRules[number], DefaultedValidationRule<unknown>> extends never
					? unknown
					: Extract<TRules[number], DefaultedValidationRule<unknown>>['defaultValue']
				: RuleValue<Extract<TRules[number], { valueKind: ValueKind }>>
			: RuleValue<Extract<TRules[number], { valueKind: 'integer' }>>
		: RuleValue<Extract<TRules[number], { valueKind: 'enum' }>>;

type RequiredFields<TSchema extends ValidationSchema> = {
	[TField in keyof TSchema]: Extract<
		RulesFor<TSchema[TField]>[number],
		RequiredValidationRule | DefaultedValidationRule<unknown>
	> extends never
		? never
		: TField;
}[keyof TSchema];

type ValidatedObject<TSchema extends ValidationSchema> = {
	-readonly [TField in RequiredFields<TSchema>]: FieldValue<RulesFor<TSchema[TField]>>;
} & {
	-readonly [TField in Exclude<keyof TSchema, RequiredFields<TSchema>>]?: FieldValue<
		RulesFor<TSchema[TField]>
	>;
};

function valueRule<TValue, TKind extends ValueKind>(
	rule: ValidationRule,
	valueKind: TKind,
	normalize: (value: unknown) => TValue | undefined,
	schema: RuleSchema = { type: valueKind },
): ValueValidationRule<TValue, TKind> {
	return Object.assign(rule, { valueKind, normalize, schema });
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

		return value.isWellFormed() ? undefined : `"${field}" must be well-formed Unicode.`;
	};

	return valueRule(rule, 'string', normalizedString);
}

function minLength(minimum: number): ValidationRule {
	const rule: ValidationRule = (field, value) => {
		if (typeof value !== 'string') {
			return undefined;
		}

		if (value.trim().length < minimum) {
			return `"${field}" must be at least ${minimum} character${minimum === 1 ? '' : 's'}.`;
		}

		return undefined;
	};

	return Object.assign(rule, { schema: { minLength: minimum } });
}

function maxLength(maximum: number): ValidationRule {
	const rule: ValidationRule = (field, value) => {
		if (typeof value !== 'string') {
			return undefined;
		}

		if (value.trim().length > maximum) {
			return `"${field}" must be at most ${maximum} character${maximum === 1 ? '' : 's'}.`;
		}

		return undefined;
	};

	return Object.assign(rule, { schema: { maxLength: maximum } });
}

function pattern(expression: RegExp): ValidationRule {
	const matcher = new RegExp(expression);

	const rule: ValidationRule = (field, value) => {
		if (typeof value !== 'string') {
			return undefined;
		}

		matcher.lastIndex = 0;

		if (!matcher.test(value.trim())) {
			return `"${field}" has an invalid format.`;
		}

		return undefined;
	};

	return matcher.flags === '' || matcher.flags === 'u'
		? Object.assign(rule, { schema: { pattern: matcher.source } })
		: rule;
}

function enumRule<const TValue extends string>(
	values: readonly TValue[],
): ValueValidationRule<TValue, 'enum'> {
	const allowedValues = [...values];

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

	return valueRule(rule, 'enum', normalize, { type: 'string', enum: allowedValues });
}

function optional(): ValidationRule & { default<T>(value: T): DefaultedValidationRule<T> } {
	return Object.assign(() => undefined, {
		default<T>(value: T): DefaultedValidationRule<T> {
			if (value === undefined || value === null) {
				throw new TypeError('An optional field default must be present.');
			}

			return Object.assign(() => undefined, { defaultValue: value });
		},
	});
}

/** Replace one validation message without losing the rule's inferred output. */
function message<TRule extends ValidationRule>(rule: TRule, text: string): TRule {
	return Object.assign(
		(...args: Parameters<ValidationRule>) => (rule(...args) === undefined ? undefined : text),
		rule,
	);
}

function isMissing(value: unknown): boolean {
	return value === undefined || value === null || value === '';
}

function parsedRule<T, K extends ValueKind>(
	kind: K,
	description: string,
	normalize: (value: unknown) => T | undefined,
	schema?: RuleSchema,
): ValueValidationRule<T, K> {
	return valueRule(
		(field, value) =>
			isMissing(value) || normalize(value) !== undefined
				? undefined
				: `"${field}" must be ${description}.`,
		kind,
		normalize,
		schema,
	);
}

function booleanRule(): ValueValidationRule<boolean, 'boolean'> {
	return parsedRule('boolean', 'a boolean', (value) => {
		if (value === true || value === 'true' || value === '1') {
			return true;
		}

		if (value === false || value === 'false' || value === '0') {
			return false;
		}

		return undefined;
	});
}

function numberRule(options: IntegerValidationOptions = {}): ValueValidationRule<number, 'number'> {
	return parsedRule('number', 'a finite number', (value) => {
		const parsed =
			typeof value === 'number'
				? value
				: options.allowNumericStrings !== false &&
					  typeof value === 'string' &&
					  /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())
					? Number(value)
					: NaN;

		return Number.isFinite(parsed) && (!Number.isInteger(parsed) || Number.isSafeInteger(parsed))
			? parsed
			: undefined;
	});
}

function urlRule(): ValueValidationRule<string, 'string'> {
	return parsedRule(
		'string',
		'an absolute HTTP(S) URL',
		(value) => {
			const text = normalizedString(value);

			if (!text || text.includes('\0') || !text.isWellFormed()) {
				return undefined;
			}

			const url = URL.parse(text);

			return url && (url.protocol === 'https:' || url.protocol === 'http:') ? text : undefined;
		},
		{ type: 'string', format: 'uri' },
	);
}

function dateRule(): ValueValidationRule<string, 'string'> {
	return parsedRule(
		'string',
		'a valid ISO date (YYYY-MM-DD)',
		(value) => {
			const text = normalizedString(value);

			if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(text)) {
				return undefined;
			}

			const date = new Date(`${text}T00:00:00Z`);

			return Number.isFinite(date.getTime()) && date.toISOString().startsWith(text)
				? text
				: undefined;
		},
		{ type: 'string', format: 'date' },
	);
}

function arrayRule(): ValueValidationRule<unknown[], 'array'>;
function arrayRule<T>(item: ValueValidationRule<T, ValueKind>): ValueValidationRule<T[], 'array'>;
function arrayRule(
	item?: ValueValidationRule<unknown, ValueKind>,
): ValueValidationRule<unknown[], 'array'> {
	return parsedRule(
		'array',
		item ? 'an array of valid values' : 'an array',
		(value) => {
			if (!Array.isArray(value)) {
				return undefined;
			}

			if (!item) {
				return [...value];
			}

			const normalized: unknown[] = [];

			for (const child of value) {
				const result = item.normalize(child);

				if (result === undefined || item('item', child, {}) !== undefined) {
					return undefined;
				}

				normalized.push(result);
			}

			return normalized;
		},
		{ type: 'array', ...(item?.schema && { items: item.schema }) },
	);
}

function objectRule<const TSchema extends ValidationSchema>(
	schema: TSchema,
): ValueValidationRule<ValidatedObject<TSchema>, 'object'> {
	return parsedRule(
		'object',
		'an object with valid fields',
		(value) => {
			try {
				return validateObject(value, schema);
			} catch (error) {
				if (!(error instanceof ValidationError)) {
					throw error;
				}

				return undefined;
			}
		},
		validationObjectSchema(schema),
	);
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

	return valueRule(rule, 'integer', (value) => integerValue(value, options), {
		type: 'integer',
		minimum: Number.MIN_SAFE_INTEGER,
		maximum: Number.MAX_SAFE_INTEGER,
	});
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

	return valueRule(rule, 'string', normalizedString, { type: 'string', format: 'email' });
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

	return valueRule(rule, 'integer', (value) => integerValue(value, options), {
		type: 'integer',
		minimum: 1,
		maximum: Number.MAX_SAFE_INTEGER,
	});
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

	return valueRule(rule, 'integer', (value) => integerValue(value, options), {
		type: 'integer',
		minimum,
		maximum,
	});
}

/** Checks run after decoding and validating a request, using the caller's scoped query. */
type DatabaseRule<T> = (value: T) => Promise<string | undefined>;

type DatabaseRules<TOutput> = {
	readonly [Field in keyof TOutput]?: DatabaseRule<NonNullable<TOutput[Field]>>;
};

type RecordLookup<T> = (value: T) => { first(): Promise<unknown> };

function exists<T>(
	lookup: RecordLookup<T>,
	text = 'The selected value does not exist.',
): DatabaseRule<T> {
	return async (value) => ((await lookup(value).first()) == null ? text : undefined);
}

function unique<T>(
	lookup: RecordLookup<T>,
	text = 'The value is already in use.',
): DatabaseRule<T> {
	return async (value) => ((await lookup(value).first()) == null ? undefined : text);
}

async function validateDatabaseRules<T>(data: T, rules: DatabaseRules<T>): Promise<void> {
	const errors = new Map<string, string[]>();

	for (const field in rules) {
		const rule = rules[field];

		const value = data[field];

		if (rule && value !== undefined && value !== null) {
			const error = await rule(value);

			if (error !== undefined) {
				errors.set(field, [error]);
			}
		}
	}

	if (errors.size > 0) {
		throw new ValidationError('The given data was invalid.', Object.fromEntries(errors));
	}
}

/** A decoded JSON object (not an array or null): string keys to arbitrary JSON values. */
function isJsonObject(value: unknown): value is Record<string, unknown> {
	return (
		value !== null &&
		typeof value === 'object' &&
		!Array.isArray(value) &&
		(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
	);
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

	for (const [field, definition] of Object.entries(schema)) {
		const rules = 'rules' in definition ? definition.rules : definition;

		const label = 'rules' in definition ? definition.label : field;

		const supplied = Object.hasOwn(body, field) ? body[field] : undefined;

		const fallback = rules.find((rule) => 'defaultValue' in rule);

		const rawValue = isMissing(supplied) && fallback ? fallback.defaultValue : supplied;

		let error: string | undefined;

		for (const rule of rules) {
			error = rule(label, rawValue, body);

			if (error !== undefined) {
				break;
			}
		}

		if (error !== undefined) {
			errors.set(field, [error]);
			continue;
		}

		if (rawValue !== undefined) {
			const transforms = rules.filter(
				(rule): rule is ValueValidationRule<unknown, ValueKind> =>
					'valueKind' in rule && 'normalize' in rule && typeof rule.normalize === 'function',
			);

			const transform =
				transforms.find((rule) => rule.valueKind === 'enum') ??
				transforms.find((rule) => rule.valueKind === 'integer') ??
				transforms[0];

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

/**
 * Describe the canonical JSON inputs to the same rules that decode the request. Custom
 * callbacks and database rules remain runtime checks; they need no schema to run.
 */
function validationObjectSchema(schema: ValidationSchema): RuleSchema {
	const properties: Array<[string, OpenApiJson]> = [];

	const requiredFields: string[] = [];

	for (const [field, definition] of Object.entries(schema)) {
		const rules = 'rules' in definition ? definition.rules : definition;

		const constraints = rules.flatMap((rule) => (rule.schema ? [rule.schema] : []));

		if (
			rules.some((rule) => 'required' in rule && rule.required === true) &&
			!rules.some((rule) => 'defaultValue' in rule)
		) {
			requiredFields.push(field);
		}

		properties.push([
			field,
			constraints.length > 1 ? { allOf: constraints } : (constraints[0] ?? {}),
		]);
	}

	return {
		type: 'object',
		properties: Object.fromEntries(properties),
		...(requiredFields.length && { required: requiredFields }),
	};
}

export type {
	DatabaseRule,
	DatabaseRules,
	IntegerValidationOptions,
	ValidatedObject,
	ValidationRule,
	ValidationSchema,
};
export {
	arrayRule,
	booleanRule,
	confirmed,
	dateRule,
	emailRule,
	enumRule,
	exists,
	integerRange,
	integerRule,
	maxLength,
	message,
	minLength,
	numberRule,
	objectRule,
	optional,
	pattern,
	positiveIntegerRule,
	required,
	stringRule,
	unique,
	urlRule,
	validateDatabaseRules,
	validateObject,
	validationObjectSchema,
};
