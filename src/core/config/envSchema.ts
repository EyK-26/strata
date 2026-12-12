interface EnvRule {
	required?: boolean;
	integer?: boolean;
	minimum?: number;
	maximum?: number;
	/** Exactly one of these strings, compared case-sensitively as every reader compares them. */
	oneOf?: readonly string[];
	/** Exactly `true` or `false`: the only values every flag reader agrees on. */
	boolean?: boolean;
	/**
	 * Never write the value into an error message. Values are shown only for integer, boolean
	 * and oneOf rules; a free-form value (pattern or required) is never shown.
	 */
	secret?: boolean;
	default?: string;
	pattern?: RegExp;
	/** How a pattern failure describes the expected value, e.g. "a ratio from 0 to 1". */
	expected?: string;
}

type EnvSchema = Record<string, EnvRule>;

/** One invalid variable. `value` is absent when the variable is missing or secret. */
interface EnvIssue {
	readonly name: string;
	readonly value?: string;
	readonly expected: string;
}

const MAX_REPORTED_VALUE_LENGTH = 80;

function describeIssue(issue: EnvIssue): string {
	if (issue.value === undefined) {
		return `  ${issue.name}: expected ${issue.expected}`;
	}

	const shown =
		issue.value.length > MAX_REPORTED_VALUE_LENGTH
			? `${issue.value.slice(0, MAX_REPORTED_VALUE_LENGTH)}…`
			: issue.value;

	return `  ${issue.name}=${JSON.stringify(shown)}: expected ${issue.expected}`;
}

/** Every invalid variable of one validation, so one restart fixes them all. */
class EnvValidationError extends Error {
	override readonly name = 'EnvValidationError';

	readonly issues: readonly EnvIssue[];

	constructor(issues: readonly EnvIssue[]) {
		super(`Invalid environment:\n${issues.map(describeIssue).join('\n')}`);
		this.issues = Object.freeze(issues.map((issue) => Object.freeze({ ...issue })));
	}
}

function defineEnvSchema<const Schema extends EnvSchema>(schema: Schema): Schema {
	return schema;
}

/** Rule mistakes are programming errors: they throw at once instead of joining the issues. */
function assertRule(name: string, rule: EnvRule): void {
	const kinds = [rule.integer, rule.boolean, rule.oneOf !== undefined].filter(Boolean).length;

	if (kinds > 1) {
		throw new TypeError(
			`Environment rule for "${name}" may use only one of integer, boolean and oneOf.`,
		);
	}

	if (
		(rule.minimum !== undefined || rule.maximum !== undefined) &&
		(!rule.integer ||
			(rule.minimum !== undefined && !Number.isSafeInteger(rule.minimum)) ||
			(rule.maximum !== undefined && !Number.isSafeInteger(rule.maximum)) ||
			(rule.minimum !== undefined && rule.maximum !== undefined && rule.minimum > rule.maximum))
	) {
		throw new TypeError(`Environment integer rule for "${name}" has invalid bounds.`);
	}

	if (
		rule.oneOf !== undefined &&
		(!Array.isArray(rule.oneOf) ||
			!rule.oneOf.length ||
			rule.oneOf.some((choice) => typeof choice !== 'string' || choice === ''))
	) {
		throw new TypeError(`Environment rule for "${name}" needs a nonempty list of choices.`);
	}
}

function integerExpectation(minimum: number | undefined, maximum: number | undefined): string {
	if (minimum !== undefined && maximum !== undefined) {
		return `an integer between ${minimum} and ${maximum}`;
	}

	if (minimum !== undefined) {
		return `an integer >= ${minimum}`;
	}

	return maximum !== undefined ? `an integer <= ${maximum}` : 'an integer';
}

/** The expectation `value` misses, or undefined when it satisfies the rule. */
function unmetExpectation(rule: EnvRule, value: string): string | undefined {
	if (rule.integer) {
		const parsed = Number.parseInt(value, 10);

		if (
			!/^[+-]?\d+$/.test(value.trim()) ||
			!Number.isSafeInteger(parsed) ||
			parsed < (rule.minimum ?? Number.NEGATIVE_INFINITY) ||
			parsed > (rule.maximum ?? Number.POSITIVE_INFINITY)
		) {
			return integerExpectation(rule.minimum, rule.maximum);
		}
	}

	if (rule.boolean && value !== 'true' && value !== 'false') {
		return 'true or false';
	}

	if (rule.oneOf && !rule.oneOf.includes(value)) {
		return `one of ${rule.oneOf.join(', ')}`;
	}

	if (rule.pattern && !new RegExp(rule.pattern.source, rule.pattern.flags).test(value)) {
		return rule.expected ?? `a value matching ${rule.pattern}`;
	}

	return undefined;
}

/**
 * Check every variable of `schema` and return the raw strings, defaults applied. A blank value
 * counts as unset. All issues are collected into one EnvValidationError.
 */
function validateEnv(
	schema: EnvSchema,
	env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
	const resolved: Record<string, string> = {};

	const issues: EnvIssue[] = [];

	for (const [name, rule] of Object.entries(schema)) {
		assertRule(name, rule);

		const rawValue = env[name];

		if (rawValue !== undefined && typeof rawValue !== 'string') {
			throw new TypeError(`Environment variable "${name}" must be a string.`);
		}

		const value = rawValue === undefined || rawValue.trim() === '' ? rule.default : rawValue;

		if (value !== undefined && typeof value !== 'string') {
			throw new TypeError(`Environment variable "${name}" must resolve to a string.`);
		}

		if (value === undefined || value.trim() === '') {
			if (rule.required) {
				issues.push({ name, expected: 'a value (required)' });
			}

			continue;
		}

		const expected = unmetExpectation(rule, value);

		if (expected !== undefined) {
			const closedShape = rule.integer || rule.boolean || rule.oneOf !== undefined;

			issues.push(closedShape && !rule.secret ? { name, value, expected } : { name, expected });
			continue;
		}

		Object.defineProperty(resolved, name, {
			value,
			enumerable: true,
			configurable: true,
			writable: true,
		});
	}

	if (issues.length) {
		throw new EnvValidationError(issues);
	}

	return resolved;
}

export type { EnvIssue, EnvRule, EnvSchema };
export { defineEnvSchema, EnvValidationError, validateEnv };

type BlankDefault<Value extends string> = Value extends `${' ' | '\t' | '\r' | '\n'}${infer Rest}`
	? BlankDefault<Rest>
	: Value extends ''
		? true
		: false;

type ResolvedRule<Rule extends EnvRule> = Rule extends { integer: true }
	? number
	: Rule extends { boolean: true }
		? boolean
		: Rule extends { oneOf: readonly (infer Choice extends string)[] }
			? Choice
			: string;

export type ResolvedEnv<Schema extends EnvSchema> = Readonly<{
	[Name in keyof Schema]: Schema[Name] extends { required: true }
		? ResolvedRule<Schema[Name]>
		: Schema[Name] extends { default: infer Default extends string }
			? BlankDefault<Default> extends true
				? ResolvedRule<Schema[Name]> | undefined
				: ResolvedRule<Schema[Name]>
			: ResolvedRule<Schema[Name]> | undefined;
}>;

/** Validate once and freeze a typed snapshot; blanks keep validateEnv's default semantics. */
export function resolveEnv<const Schema extends EnvSchema>(
	schema: Schema,
	env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedEnv<Schema> {
	const validated = validateEnv(schema, env);

	const resolved: Record<string, string | number | boolean | undefined> = {};

	for (const [name, rule] of Object.entries(schema)) {
		const value = validated[name];

		// An optional blank default is omitted by validateEnv, and stays absent here.
		Object.defineProperty(resolved, name, {
			value:
				value === undefined
					? undefined
					: rule.integer
						? Number(value)
						: rule.boolean
							? value === 'true'
							: value,
			enumerable: true,
		});
	}

	return Object.freeze(resolved) as ResolvedEnv<Schema>;
}
