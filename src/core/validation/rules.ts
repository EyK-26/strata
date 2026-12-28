import { ValidationError } from '../errors/http';
import { frameworkText, visitorText } from '../language/language';
import type { FrameworkText, Values } from '../language/translate';
import type { OpenApiJson, OpenApiSchema } from '../openapi/registeredRoute';

import {
	after,
	before,
	different,
	distinct,
	isJsonObject,
	multipleOf,
	prohibitedIf,
	requiredIf,
	requiredUnless,
	requiredWith,
	same,
} from './conditions';
import { fileRule } from './uploads';

type RuleSchema = Exclude<OpenApiSchema, boolean>;

const evaluateRule = Symbol('evaluateRule');

class RuleFailure {
	constructor(
		readonly message: string,
		readonly details?: ReadonlyArray<readonly [string, string[]]>,
	) {}

	addTo(errors: Array<[string, string[]]>, field: string): void {
		if (!this.details) {
			errors.push([field, [this.message]]);

			return;
		}

		for (const [path, messages] of this.details) {
			errors.push([`${field}.${path}`, messages]);
		}
	}
}

type ValueResult<T> = T | undefined | RuleFailure;

type RuleEvaluator<T> = (
	value: unknown,
	field: string,
	payload: Record<string, unknown>,
) => ValueResult<T>;

type BuiltinEvaluator = RuleEvaluator<unknown> & { readonly rank: number };

type ValidationRule = ((
	value: unknown,
	field: string,
	payload: Record<string, unknown>,
) => string | undefined) & {
	readonly schema?: RuleSchema;
};

/** Keep the single-pass implementation out of exported rule and request declarations. */
function evaluator(rule: ValidationRule & { readonly [evaluateRule]?: BuiltinEvaluator }) {
	return rule[evaluateRule];
}

type FieldRules =
	readonly ValidationRule[] | Readonly<{ label: string; rules: readonly ValidationRule[] }>;

type ValidationSchema = Readonly<Record<string, FieldRules>>;

type RulesFor<TField extends FieldRules> = TField extends {
	readonly rules: infer TRules extends readonly ValidationRule[];
}
	? TRules
	: Extract<TField, readonly ValidationRule[]>;

type RequiredValidationRule = ValidationRule & { readonly required: true };

type ValueKind = 'string' | 'integer' | 'enum' | 'boolean' | 'number' | 'array' | 'object' | 'file';

type DefaultedValidationRule<T> = ValidationRule & { readonly defaultValue: T };

type ValueValidationRule<TValue, TKind extends ValueKind> = ValidationRule & {
	readonly valueKind: TKind;
	readonly normalize: (value: unknown) => TValue | undefined;
};

type RuleValue<TRule> = [TRule] extends [never]
	? unknown
	: TRule extends { readonly normalize: (value: unknown) => infer TValue }
		? Exclude<TValue, undefined>
		: unknown;

type FirstValueRule<
	TRules extends readonly ValidationRule[],
	TKind extends ValueKind,
> = TRules extends readonly [
	infer TFirst extends ValidationRule,
	...infer TRest extends readonly ValidationRule[],
]
	? TFirst extends { valueKind: TKind }
		? TFirst
		: FirstValueRule<TRest, TKind>
	: Extract<TRules[number], { valueKind: TKind }>;

type FieldValue<TRules extends readonly ValidationRule[]> =
	FirstValueRule<TRules, 'enum'> extends never
		? FirstValueRule<TRules, 'integer'> extends never
			? RuleValue<FirstValueRule<TRules, ValueKind>>
			: RuleValue<FirstValueRule<TRules, 'integer'>>
		: RuleValue<FirstValueRule<TRules, 'enum'>>;

type Sometimes = ValidationRule & { readonly sometimes: true };

type Nullable = ValidationRule & { readonly nullable: true };

/** Accept an explicit `null` and keep it, so a request can clear a nullable column. */
function nullable(): Nullable {
	return Object.assign(() => undefined, { nullable: true as const });
}

/**
 * Require any value but `undefined` and `null`: `[]`, `""`, `0` and `false` are values of a JSON
 * column, which `required()` would refuse as empty.
 */
function present(): RequiredValidationRule {
	const rule: ValidationRule = (value, field) =>
		value === undefined || value === null
			? frameworkText('":field" is required.', { field })
			: undefined;

	return Object.assign(rule, { required: true as const });
}

/**
 * Any JSON value. A JSON body is taken as it is; a `WebFormRequest` reads the text of a form
 * field as JSON, refusing what is none.
 */
function jsonRule(): ValidationRule & { readonly json: true } {
	return Object.assign(() => undefined, { json: true as const });
}

/** `day` is the date `text` states, and in a year PostgreSQL accepts: it has no year zero. */
function isCalendarDay(day: Date, text: string): boolean {
	return day.toISOString().startsWith(text) && !text.startsWith('0000');
}

/** The instant falls in the years 0001 to 9999 UTC, which every reader of the column can take. */
function isStorableInstant(text: string): boolean {
	const year = new Date(text).getUTCFullYear();

	return year >= 1 && year <= 9999;
}

type DateForm = Readonly<{
	description: string;
	parse: (value: unknown) => string | undefined;
}>;

/** What `date()` accepts. A model takes the same strings for its `date` fields. */
const ISO_DATE: DateForm = {
	description: 'a valid ISO date (YYYY-MM-DD)',
	parse(value) {
		const text = normalizedString(value);

		if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(text)) {
			return undefined;
		}

		const date = new Date(`${text}T00:00:00Z`);

		return Number.isFinite(date.getTime()) && isCalendarDay(date, text) ? text : undefined;
	},
};

/** ISO 8601 with a time zone: without one, the instant depends on where it is read. */
const ISO_DATE_TIME: DateForm = {
	description: 'an ISO 8601 date and time with a time zone',
	parse(value) {
		const text = normalizedString(value);

		const match =
			text &&
			/^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.exec(
				text,
			);

		const day = match && new Date(`${match[1]}T00:00:00Z`);

		return day &&
			Number.isFinite(day.getTime()) &&
			isCalendarDay(day, match[1] ?? '') &&
			isStorableInstant(text)
			? text
			: undefined;
	},
};

function dateTimeRule(): ValueValidationRule<string, 'string'> {
	return parsedRule(
		'string',
		['":field" must be a date and time with a time zone, such as 2026-01-31T14:00:00Z.'],
		ISO_DATE_TIME.parse,
		{ type: 'string', format: 'date-time' },
	);
}

function sometimes(): Sometimes {
	return Object.assign(() => undefined, { sometimes: true as const });
}

function decimal(min: number, max = min): ValueValidationRule<string, 'string'> {
	if (
		!Number.isSafeInteger(min) ||
		!Number.isSafeInteger(max) ||
		min < 0 ||
		max < min ||
		max > 1000
	) {
		throw new RangeError('Expected 0 to 1000 decimal places.');
	}

	const fraction =
		min === 0 ? (max === 0 ? '' : `(?:[.][0-9]{1,${max}})?`) : `[.][0-9]{${min},${max}}`;

	const pattern = `^[+-]?[0-9]+${fraction}$`;

	const expression = new RegExp(pattern);

	const example = max === 0 ? '12' : `12.${'5'.padEnd(Math.max(min, 1), '0')}`;

	return parsedRule(
		'string',
		['":field" must be a number such as :example.', { example }],
		(value) => (typeof value === 'string' && expression.test(value) ? value : undefined),
		{ type: 'string', pattern },
	);
}

type RequiredFields<TSchema extends ValidationSchema> = {
	[TField in keyof TSchema]: Extract<RulesFor<TSchema[TField]>[number], Sometimes> extends never
		? Extract<
				RulesFor<TSchema[TField]>[number],
				RequiredValidationRule | DefaultedValidationRule<unknown>
			> extends never
			? never
			: TField
		: never;
}[keyof TSchema];

type OutputValue<TRules extends readonly ValidationRule[]> =
	FieldValue<TRules> | (Extract<TRules[number], Nullable> extends never ? never : null);

type ValidatedObject<TSchema extends ValidationSchema> = {
	-readonly [TField in RequiredFields<TSchema>]: OutputValue<RulesFor<TSchema[TField]>>;
} & {
	-readonly [TField in Exclude<keyof TSchema, RequiredFields<TSchema>>]?: OutputValue<
		RulesFor<TSchema[TField]>
	>;
};

function normalizationRank(kind: ValueKind): number {
	return kind === 'enum' ? 3 : kind === 'integer' ? 2 : 1;
}

function valueRule<TValue, TKind extends ValueKind>(
	valueKind: TKind,
	evaluate: RuleEvaluator<TValue>,
	schema: RuleSchema = { type: valueKind },
): ValueValidationRule<TValue, TKind> {
	const rule: ValidationRule = (value, field, payload) => {
		const result = evaluate(value, field, payload);

		return result instanceof RuleFailure ? result.message : undefined;
	};

	const normalize = (value: unknown): TValue | undefined => {
		const result = evaluate(value, 'value', {});

		return result instanceof RuleFailure ? undefined : result;
	};

	return Object.assign(rule, {
		valueKind,
		normalize,
		schema,
		[evaluateRule]: Object.assign(evaluate, { rank: normalizationRank(valueKind) }),
	});
}

function normalizedString(value: unknown): string | undefined {
	return typeof value === 'string' ? value.trim() : undefined;
}

function required(): RequiredValidationRule {
	const rule: ValidationRule = (value, field) => {
		if (
			value === undefined ||
			value === null ||
			(typeof value === 'string' && value.trim() === '') ||
			(Array.isArray(value) && value.length === 0)
		) {
			return frameworkText('":field" is required.', { field });
		}

		return undefined;
	};

	return Object.assign(rule, { required: true as const });
}

function stringRule(): ValueValidationRule<string, 'string'> {
	return valueRule('string', (value, field) => {
		if (value === undefined || value === null) {
			return undefined;
		}

		if (typeof value !== 'string') {
			return new RuleFailure(frameworkText('":field" must be a string.', { field }));
		}

		// PostgreSQL text cannot store U+0000.
		if (value.includes('\0')) {
			return new RuleFailure(
				frameworkText('":field" must not contain a NUL character.', { field }),
			);
		}

		return value.isWellFormed()
			? value.trim()
			: new RuleFailure(frameworkText('":field" must be well-formed Unicode.', { field }));
	});
}

/** Compare by Unicode code point. Each point occupies one or two UTF-16 units. */
function compareTrimmedLength(value: string, limit: number): number {
	const text = value.trim();

	// Most inputs are unambiguous without walking the string.
	if (text.length < limit || text.length > 2 * limit) {
		return text.length - limit;
	}

	let count = 0;

	for (const _ of text) {
		count += 1;

		if (count > limit) {
			break;
		}
	}

	return count - limit;
}

function minLength(minimum: number): ValidationRule {
	const rule: ValidationRule = (value, field) => {
		if (typeof value !== 'string') {
			return undefined;
		}

		if (compareTrimmedLength(value, minimum) < 0) {
			return minimum === 1
				? frameworkText('":field" must be at least 1 character.', { field })
				: frameworkText('":field" must be at least :min characters.', { field, min: minimum });
		}

		return undefined;
	};

	return Object.assign(rule, { schema: { minLength: minimum } });
}

function maxLength(maximum: number): ValidationRule {
	const rule: ValidationRule = (value, field) => {
		if (typeof value !== 'string') {
			return undefined;
		}

		if (compareTrimmedLength(value, maximum) > 0) {
			return maximum === 1
				? frameworkText('":field" must be at most 1 character.', { field })
				: frameworkText('":field" must be at most :max characters.', { field, max: maximum });
		}

		return undefined;
	};

	return Object.assign(rule, { schema: { maxLength: maximum } });
}

function pattern(expression: RegExp): ValidationRule {
	const matcher = new RegExp(expression);

	const rule: ValidationRule = (value, field) => {
		if (typeof value !== 'string') {
			return undefined;
		}

		matcher.lastIndex = 0;

		if (!matcher.test(value.trim())) {
			return frameworkText('":field" has an invalid format.', { field });
		}

		return undefined;
	};

	// Text that may not be empty is not there when its input is left blank.
	matcher.lastIndex = 0;

	const refusesBlank = !matcher.test('');

	return matcher.flags === '' || matcher.flags === 'u'
		? Object.assign(rule, { refusesBlank, schema: { pattern: matcher.source } })
		: Object.assign(rule, { refusesBlank });
}

function enumRule<const TValue extends string>(
	values: readonly TValue[],
): ValueValidationRule<TValue, 'enum'> {
	const allowedValues = [...values];

	return valueRule(
		'enum',
		(value, field) => {
			if (value === undefined || value === null) {
				return undefined;
			}

			const normalized = normalizedString(value);

			return (
				allowedValues.find((allowed) => allowed === normalized) ??
				new RuleFailure(
					frameworkText('":field" must be one of: :values.', {
						field,
						values: allowedValues.join(', '),
					}),
				)
			);
		},
		{ type: 'string', enum: allowedValues },
	);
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
	const evaluate = evaluator(rule);

	return Object.assign(
		(...args: Parameters<ValidationRule>) => (rule(...args) === undefined ? undefined : text),
		rule,
		evaluate && {
			[evaluateRule]: Object.assign(
				(...args: Parameters<ValidationRule>) => {
					const result = evaluate(...args);

					return result instanceof RuleFailure ? new RuleFailure(text) : result;
				},
				{ rank: evaluate.rank },
			),
		},
	);
}

function isMissing(value: unknown): boolean {
	return value === undefined || value === null || value === '';
}

/** What a value of the wrong form is told: a text and, beside the field, what fills it. */
type Refusal = readonly [text: FrameworkText, values?: Values];

function parsedRule<T, K extends ValueKind>(
	kind: K,
	[text, values]: Refusal,
	parse: (value: unknown, field: string) => ValueResult<T>,
	schema?: RuleSchema,
): ValueValidationRule<T, K> {
	return valueRule(
		kind,
		(value, field) => {
			if (isMissing(value)) {
				return undefined;
			}

			const result = parse(value, field);

			if (result !== undefined && !(result instanceof RuleFailure)) {
				return result;
			}

			return new RuleFailure(
				frameworkText(text, { field, ...values }),
				result instanceof RuleFailure ? result.details : undefined,
			);
		},
		schema,
	);
}

function booleanRule(): ValueValidationRule<boolean, 'boolean'> {
	return parsedRule('boolean', ['":field" must be a boolean.'], (value) => {
		if (value === true || value === 'true' || value === '1') {
			return true;
		}

		if (value === false || value === 'false' || value === '0') {
			return false;
		}

		return undefined;
	});
}

function numberRule(options: NumberValidationOptions = {}): ValueValidationRule<number, 'number'> {
	return parsedRule('number', ['":field" must be a finite number.'], (value) => {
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
		['":field" must be an absolute HTTP(S) URL.'],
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
	return parsedRule('string', ['":field" must be a date such as 2026-01-31.'], ISO_DATE.parse, {
		type: 'string',
		format: 'date',
	});
}

function arrayRule(): ValueValidationRule<unknown[], 'array'>;
function arrayRule<T>(item: ValueValidationRule<T, ValueKind>): ValueValidationRule<T[], 'array'>;
function arrayRule(
	item?: ValueValidationRule<unknown, ValueKind>,
): ValueValidationRule<unknown[], 'array'> {
	return parsedRule(
		'array',
		[item ? '":field" must be an array of valid values.' : '":field" must be an array.'],
		(value, field) => {
			if (!Array.isArray(value)) {
				return undefined;
			}

			if (!item) {
				return [...value];
			}

			const evaluate = evaluator(item);

			const normalized: unknown[] = [];

			for (let index = 0; index < value.length; index += 1) {
				const child: unknown = value[index];

				const label = `${field}.${index}`;

				let result: unknown;

				if (evaluate) {
					result = evaluate(child, label, {});
				} else {
					const error = item(child, label, {});

					result = error === undefined ? item.normalize(child) : new RuleFailure(error);
				}

				if (result instanceof RuleFailure || result === undefined) {
					const failure =
						result ??
						new RuleFailure(frameworkText('":field" must have a valid value.', { field: label }));

					const errors: Array<[string, string[]]> = [];

					failure.addTo(errors, String(index));

					return new RuleFailure(failure.message, errors);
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
		['":field" must be an object with valid fields.'],
		(value) => evaluateObject(value, schema),
		validationObjectSchema(schema),
	);
}

interface NumberValidationOptions {
	/** Default true coerces whole decimal form strings; false requires JSON numbers. */
	allowNumericStrings?: boolean;
}

interface IntegerValidationOptions extends NumberValidationOptions {
	minimum?: number;
	maximum?: number;
}

function integerValue(value: unknown, options: NumberValidationOptions): number | undefined {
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

/** What the message says an integer must be, within the bounds that were asked for. */
function integerRefusal({ minimum: min, maximum: max }: IntegerValidationOptions): Refusal {
	if (max !== undefined) {
		return min === undefined
			? ['":field" must be an integer of at most :max.', { max }]
			: ['":field" must be an integer between :min and :max.', { min, max }];
	}

	if (min === undefined) {
		return ['":field" must be an integer.'];
	}

	return min === 1
		? ['":field" must be a positive integer.']
		: ['":field" must be an integer of at least :min.', { min }];
}

function integerRule(
	options: IntegerValidationOptions = {},
): ValueValidationRule<number, 'integer'> {
	const { minimum = Number.MIN_SAFE_INTEGER, maximum = Number.MAX_SAFE_INTEGER } = options;

	if (!Number.isSafeInteger(minimum) || !Number.isSafeInteger(maximum) || minimum > maximum) {
		throw new TypeError('Integer bounds must be safe integers in ascending order.');
	}

	return parsedRule(
		'integer',
		integerRefusal(options),
		(value) => {
			const parsed = integerValue(value, options);

			return parsed !== undefined && parsed >= minimum && parsed <= maximum ? parsed : undefined;
		},
		{ type: 'integer', minimum, maximum },
	);
}

/** A PostgreSQL BIGINT as text, which keeps the digits a number would lose. */
function bigintString(minimum = -(2n ** 63n)): ValueValidationRule<string, 'string'> {
	const pattern = '^(0|-?[1-9][0-9]{0,18})$';

	const expression = new RegExp(pattern);

	return parsedRule(
		'string',
		['":field" must be a 64-bit integer in a string.'],
		(value) => {
			const text = typeof value === 'string' ? value.trim() : '';

			return expression.test(text) && BigInt(text) >= minimum && BigInt(text) < 2n ** 63n
				? text
				: undefined;
		},
		{ type: 'string', pattern },
	);
}

function emailRule(): ValueValidationRule<string, 'string'> {
	return valueRule(
		'string',
		(value, field) => {
			if (value === undefined || value === null) {
				return undefined;
			}

			const normalized = normalizedString(value);

			return normalized !== undefined && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)
				? normalized
				: new RuleFailure(frameworkText('":field" must be a valid email address.', { field }));
		},
		{ type: 'string', format: 'email' },
	);
}

function confirmed(fieldName: string): ValidationRule {
	return (value, field, payload) => {
		const confirmationKey = `${fieldName}_confirmation`;

		const confirmation = payload[confirmationKey];

		if (value !== confirmation) {
			return frameworkText('":field" confirmation does not match.', { field });
		}

		return undefined;
	};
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
function isValueRule(rule: ValidationRule): rule is ValueValidationRule<unknown, ValueKind> {
	return 'valueKind' in rule && 'normalize' in rule && typeof rule.normalize === 'function';
}

/** The name a message gives a field: its label, or the field's own name, looked up. */
function fieldLabel(field: string, definition: ValidationSchema[string]): string {
	return visitorText('rules' in definition ? definition.label : field);
}

function evaluateObject<const TSchema extends ValidationSchema>(
	payload: unknown,
	schema: TSchema,
): ValidatedObject<TSchema> | RuleFailure {
	if (!isJsonObject(payload)) {
		return new RuleFailure('Request body must be a JSON object.');
	}

	const errors: Array<[string, string[]]> = [];

	const output: Array<[string, unknown]> = [];

	for (const [field, definition] of Object.entries(schema)) {
		const rules = 'rules' in definition ? definition.rules : definition;

		const label = fieldLabel(field, definition);

		if (!Object.hasOwn(payload, field) && rules.some((rule) => 'sometimes' in rule)) {
			continue;
		}

		const supplied = Object.hasOwn(payload, field) ? payload[field] : undefined;

		if (supplied === null && rules.some((rule) => 'nullable' in rule)) {
			output.push([field, null]);
			continue;
		}

		const fallback = isMissing(supplied) ? rules.find((rule) => 'defaultValue' in rule) : undefined;

		const rawValue = fallback ? fallback.defaultValue : supplied;

		let failure: RuleFailure | undefined;

		let value: unknown;

		let rank = 0;

		let customTransform: ValueValidationRule<unknown, ValueKind> | undefined;

		for (const rule of rules) {
			const evaluate = evaluator(rule);

			if (evaluate) {
				const result = evaluate(rawValue, label, payload);

				if (result instanceof RuleFailure) {
					failure = result;
					break;
				}

				if (evaluate.rank > rank) {
					rank = evaluate.rank;
					value = result;
					customTransform = undefined;
				}

				continue;
			}

			const error = rule(rawValue, label, payload);

			if (error !== undefined) {
				failure = new RuleFailure(error);
				break;
			}

			if (isValueRule(rule)) {
				const next = normalizationRank(rule.valueKind);

				if (next > rank) {
					rank = next;
					value = undefined;
					customTransform = rule;
				}
			}
		}

		if (failure) {
			failure.addTo(errors, field);
			continue;
		}

		if (rank === 0) {
			value = typeof rawValue === 'string' ? rawValue.trim() : rawValue;
		} else if (customTransform && rawValue !== undefined) {
			value = customTransform.normalize(rawValue);
		}

		if (value !== undefined) {
			output.push([field, value]);
		} else if (fallback) {
			errors.push([
				field,
				[frameworkText('":field" must have a valid default value.', { field: label })],
			]);
		} else if (rules.some((rule) => 'required' in rule || 'defaultValue' in rule)) {
			errors.push([field, [frameworkText('":field" must have a valid value.', { field: label })]]);
		}
	}

	if (errors.length > 0) {
		return new RuleFailure('The given data was invalid.', errors);
	}

	return Object.fromEntries(output) as ValidatedObject<TSchema>;
}

/** Strip undeclared fields and return normalized values inferred from the schema. */
function validateObject<const TSchema extends ValidationSchema>(
	payload: unknown,
	schema: TSchema,
): ValidatedObject<TSchema> {
	const result = evaluateObject(payload, schema);

	if (result instanceof RuleFailure) {
		throw new ValidationError(result.message, result.details && Object.fromEntries(result.details));
	}

	return result;
}

function jsonDefault(value: unknown, ancestors = new Set<object>()): OpenApiJson | undefined {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') {
		return value;
	}

	if (typeof value === 'number') {
		return Number.isFinite(value) ? value : undefined;
	}

	if ((!Array.isArray(value) && !isJsonObject(value)) || ancestors.has(value)) {
		return undefined;
	}

	ancestors.add(value);

	const entries: Array<[string, OpenApiJson]> = [];

	for (const [key, child] of Array.isArray(value) ? [...value].entries() : Object.entries(value)) {
		const result = jsonDefault(child, ancestors);

		if (result === undefined) {
			return undefined;
		}

		entries.push([String(key), result]);
	}

	ancestors.delete(value);

	return Array.isArray(value) ? entries.map(([, result]) => result) : Object.fromEntries(entries);
}

/**
 * Describe the canonical JSON inputs to the same rules that decode the request. Custom
 * callbacks and database rules remain runtime checks; they need no schema to run.
 */
function validationObjectSchema(schema: ValidationSchema): RuleSchema {
	const properties: Array<[string, OpenApiSchema]> = [];

	const requiredFields: string[] = [];

	for (const [field, definition] of Object.entries(schema)) {
		const rules = 'rules' in definition ? definition.rules : definition;

		const constraints = rules.flatMap((rule) => (rule.schema ? [rule.schema] : []));

		const fallback = rules.find((rule) => 'defaultValue' in rule);

		if (
			!fallback &&
			!rules.some((rule) => 'sometimes' in rule) &&
			rules.some((rule) => 'required' in rule && rule.required === true)
		) {
			requiredFields.push(field);
		}

		const defaultValue = fallback && jsonDefault(fallback.defaultValue);

		const fieldSchema = constraints.length > 1 ? { allOf: constraints } : (constraints[0] ?? {});

		const accepted = rules.some((rule) => 'nullable' in rule)
			? { anyOf: [fieldSchema, { type: 'null' }] }
			: fieldSchema;

		properties.push([
			field,
			defaultValue === undefined ? accepted : { ...accepted, default: defaultValue },
		]);
	}

	return {
		type: 'object',
		properties: Object.fromEntries(properties),
		...(requiredFields.length && { required: requiredFields }),
	};
}

/** Every built-in rule of a request field. A rule of your own is a function of this shape. */
const rule = Object.freeze({
	required,
	present,
	optional,
	nullable,
	sometimes,
	string: stringRule,
	integer: integerRule,
	bigint: bigintString,
	number: numberRule,
	boolean: booleanRule,
	enum: enumRule,
	array: arrayRule,
	object: objectRule,
	json: jsonRule,
	file: fileRule,
	email: emailRule,
	url: urlRule,
	date: dateRule,
	timestamp: dateTimeRule,
	decimal,
	minLength,
	maxLength,
	pattern,
	multipleOf,
	confirmed,
	same,
	different,
	distinct,
	before,
	after,
	requiredIf,
	requiredUnless,
	requiredWith,
	prohibitedIf,
	message,
});

export type {
	DatabaseRules,
	ValidatedObject,
	ValidationRule,
	ValidationSchema,
	ValueValidationRule,
};
export { ISO_DATE, ISO_DATE_TIME };
export {
	exists,
	fieldLabel,
	rule,
	unique,
	validateDatabaseRules,
	validateObject,
	validationObjectSchema,
};
