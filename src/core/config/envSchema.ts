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
	 * and oneOf rules, and only when they look like a mistyped choice (see displayableValue); a
	 * free-form value (pattern or required) is never shown.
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

/**
 * A value an error message may repeat: short and made of name characters, like a mistyped
 * choice or number, possibly with stray whitespace around it (shown escaped, so the mistake is
 * visible). A URL, key or token is never shown, whichever variable it was put in.
 */
function displayableValue(value: string): string | undefined {
	return /^\s{0,4}[A-Za-z0-9_.+-]{1,24}\s{0,4}$/.test(value) ? value : undefined;
}

function describeIssue(issue: EnvIssue): string {
	return issue.value === undefined
		? `  ${issue.name}: expected ${issue.expected}`
		: `  ${issue.name}=${JSON.stringify(issue.value)}: expected ${issue.expected}`;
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

/** Join subsystem schemas; a variable declared twice is a programming error, not an override. */
function composeEnvSchemas(...schemas: readonly EnvSchema[]): Readonly<EnvSchema> {
	const composed: EnvSchema = {};

	for (const schema of schemas) {
		for (const [name, rule] of Object.entries(schema)) {
			if (Object.hasOwn(composed, name)) {
				throw new TypeError(`Environment variable "${name}" is declared by two schemas.`);
			}

			Object.defineProperty(composed, name, { value: rule, enumerable: true });
		}
	}

	return Object.freeze(composed);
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

	if (rule.default !== undefined && typeof rule.default !== 'string') {
		throw new TypeError(`Environment variable "${name}" must resolve to a string.`);
	}

	const fallback = rule.default?.trim();

	if (fallback && rule.required) {
		throw new TypeError(`Environment rule for "${name}" cannot be both required and defaulted.`);
	}

	if (fallback && unmetExpectation(rule, fallback) !== undefined) {
		throw new TypeError(`Environment rule for "${name}" has a default that breaks the rule.`);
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
			!/^[+-]?\d+$/.test(value) ||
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
 * Check every variable of `schema` and return its string, defaults applied. Values are compared
 * exactly, as the readers that compare raw strings do; only a blank value is special, and counts
 * as unset. All issues are collected into one EnvValidationError.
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

		const value = rawValue?.trim() ? rawValue : rule.default?.trim();

		if (!value) {
			if (rule.required) {
				issues.push({ name, expected: 'a value (required)' });
			}

			continue;
		}

		const expected = unmetExpectation(rule, value);

		if (expected !== undefined) {
			const closedShape = rule.integer || rule.boolean || rule.oneOf !== undefined;

			const shown = closedShape && !rule.secret ? displayableValue(value) : undefined;

			issues.push(shown === undefined ? { name, expected } : { name, value: shown, expected });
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
export { composeEnvSchemas, defineEnvSchema, displayableValue, EnvValidationError, validateEnv };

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
