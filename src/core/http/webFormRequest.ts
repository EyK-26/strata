import { ValidationError } from '@getstrata/core/errors/http';
import type { ValidationRule, ValidationSchema } from '@getstrata/core/validation/rules';

import { FormRequest } from './formRequest';
import { type FormBodyOptions, parseFormBody, type PreservedFormValues } from './parseFormBody';
import { parseJsonBody } from './validation';

function isJsonRequest(request: Request): boolean {
	const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();

	return mediaType === 'application/json' || mediaType?.match(/^application\/[^/]+\+json$/) != null;
}

function readJson(request: Request): Promise<unknown> {
	return parseJsonBody(request, (body) => body);
}

function hasKind(rule: ValidationRule, kind: 'array' | 'boolean'): boolean {
	return 'valueKind' in rule && rule.valueKind === kind;
}

/** A typed rule (email, enum, number, a pattern and so on) that cannot take a blank input. */
function rejectsBlank(rule: ValidationRule): boolean {
	return (
		('refusesBlank' in rule && rule.refusesBlank === true) ||
		('normalize' in rule &&
			typeof rule.normalize === 'function' &&
			rule.normalize('') === undefined)
	);
}

/** An empty text input, or a file input nothing was chosen for. */
function isBlank(entry: unknown): boolean {
	return entry instanceof File
		? // Bun leaves the name of a part with no file name undefined.
			entry.size === 0 && !entry.name
		: typeof entry === 'string' && entry.trim() === '';
}

function rulesOf(definition: ValidationSchema[string]) {
	return 'rules' in definition ? definition.rules : definition;
}

/** Where a blank input stands for no value: `null` for a nullable field, and nothing otherwise. */
function withoutValue(
	field: string,
	rules: readonly ValidationRule[],
): Array<[string, null | undefined]> {
	if (rules.some((rule) => 'nullable' in rule)) {
		return [[field, null]];
	}

	// The form sent the field, so `sometimes` does not skip it: `required` still has its say. A
	// default belongs to a field that was left out, as one `sometimes` skips is.
	return rules.some((rule) => 'sometimes' in rule) && !rules.some((rule) => 'defaultValue' in rule)
		? [[field, undefined]]
		: [];
}

/** An unchecked checkbox sends nothing and a checked one sends `on` unless it has a value. */
function checkboxValue(entry: unknown): unknown {
	if (entry === undefined || isBlank(entry) || entry === 'off') {
		return false;
	}

	return entry === 'on' ? true : entry;
}

/**
 * Forms send every value as text and may repeat a name, so the schema decides the shape:
 * array fields collect every filled value (also sent as `name[]`), boolean fields follow
 * checkbox rules with the last value winning, and other fields take exactly one.
 */
function shapeFormValues(
	values: PreservedFormValues,
	schema: ValidationSchema,
): Record<string, unknown> {
	const fields = new Map<string, unknown[]>();

	for (const [name, entries] of Object.entries(values)) {
		const base = name.endsWith('[]') ? name.slice(0, -2) : name;

		const definition = Object.hasOwn(schema, base) ? schema[base] : undefined;

		const field =
			definition && rulesOf(definition).some((rule) => hasKind(rule, 'array')) ? base : name;

		fields.set(field, [...(fields.get(field) ?? []), ...entries]);
	}

	for (const [field, definition] of Object.entries(schema)) {
		if (!fields.has(field) && rulesOf(definition).some((rule) => hasKind(rule, 'boolean'))) {
			fields.set(field, []);
		}
	}

	const payload: Array<[string, unknown]> = [];

	const errors: Array<[string, string[]]> = [];

	for (const [field, entries] of fields) {
		const definition = Object.hasOwn(schema, field) ? schema[field] : undefined;

		if (!definition) {
			payload.push([field, entries.length === 1 ? entries[0] : entries]);
			continue;
		}

		const rules = rulesOf(definition);

		if (rules.some((rule) => hasKind(rule, 'array'))) {
			payload.push([field, entries.filter((entry) => !isBlank(entry))]);
		} else if (rules.some((rule) => hasKind(rule, 'boolean'))) {
			payload.push([field, checkboxValue(entries.at(-1))]);
		} else if (entries.length > 1) {
			const label = 'rules' in definition ? definition.label : field;

			errors.push([field, [`"${label}" must be submitted only once.`]]);
		} else if (rules.some((rule) => 'json' in rule)) {
			if (isBlank(entries[0])) {
				payload.push(...withoutValue(field, rules));
			} else {
				try {
					payload.push([field, JSON.parse(String(entries[0]))]);
				} catch {
					const label = 'rules' in definition ? definition.label : field;

					errors.push([field, [`"${label}" must be valid JSON.`]]);
				}
			}
		} else if (!isBlank(entries[0])) {
			payload.push([field, entries[0]]);
		} else if (!rules.some(rejectsBlank)) {
			payload.push([field, '']);
		} else {
			// Emptying the input of a number or a date leaves no value to read.
			payload.push(...withoutValue(field, rules));
		}
	}

	if (errors.length > 0) {
		throw new ValidationError('The given data was invalid.', Object.fromEntries(errors));
	}

	return Object.fromEntries(payload);
}

abstract class WebFormRequest<TOutput> extends FormRequest<TOutput> {
	readonly #preserveRepeated: boolean;

	/** For custom parsers. Requests built with `rules()` take each field's shape from the schema. */
	constructor(options: FormBodyOptions = {}) {
		super();
		this.#preserveRepeated = options.preserveRepeated === true;
	}

	static override rules<const TSchema extends ValidationSchema>(
		schema: TSchema,
	): ReturnType<typeof FormRequest.rules<TSchema>> {
		return WebFormRequest.schemaRequest(schema, async (request) =>
			isJsonRequest(request)
				? readJson(request)
				: shapeFormValues(await parseFormBody(request, { preserveRepeated: true }), schema),
		);
	}

	protected override readPayload(request: Request): Promise<unknown> {
		return isJsonRequest(request)
			? readJson(request)
			: parseFormBody(request, { preserveRepeated: this.#preserveRepeated });
	}
}

export { WebFormRequest };
