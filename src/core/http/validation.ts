import { currentAuthUser } from '@getstrata/core/auth/authContext';
import { BadRequestError, HttpError, ValidationError } from '@getstrata/core/errors/http';
import { currentTenant } from '@getstrata/core/tenant/tenantContext';
import { positiveIntegerRule } from '@getstrata/core/validation/rules';

function buildRequestCacheKey(fallbackPath: string, request?: Request): string {
	if (!request) {
		return fallbackPath;
	}

	const url = new URL(request.url);

	const user = currentAuthUser();

	const authScope = user ? `u:${user.id}` : 'guest';

	const tenantScope = `t:${currentTenant()?.id ?? 'none'}`;

	return `${authScope}|${tenantScope}|${url.pathname}${url.search}`;
}

function getQueryParams(request?: Request): URLSearchParams {
	if (!request) {
		return new URLSearchParams();
	}

	return new URL(request.url).searchParams;
}

function parseOptionalPositiveIntQueryParam(
	params: URLSearchParams,
	name: string,
): number | undefined {
	const value = params.get(name);

	if (value === null || value.trim() === '') {
		return undefined;
	}

	const parsed = Number(value);

	if (!/^[0-9]+$/.test(value.trim()) || !Number.isSafeInteger(parsed) || parsed <= 0) {
		throw new ValidationError(`Invalid query parameter "${name}". Expected a positive integer.`);
	}

	return parsed;
}

function parseOptionalBooleanQueryParam(
	params: URLSearchParams,
	name: string,
): boolean | undefined {
	const value = params.get(name);

	if (value === null || value.trim() === '') {
		return undefined;
	}

	switch (value.toLowerCase()) {
		case 'true':
		case '1':
			return true;
		case 'false':
		case '0':
			return false;
		default:
			throw new ValidationError(`Invalid query parameter "${name}". Expected a boolean.`);
	}
}

/** The allowed member equal to `value`, typed as the member rather than as a plain string. */
function findAllowedValue<TValue extends string>(
	allowedValues: readonly TValue[],
	value: string,
): TValue | undefined {
	return allowedValues.find((allowed) => allowed === value);
}

function parseOptionalEnumQueryParam<TValue extends string>(
	params: URLSearchParams,
	name: string,
	allowedValues: readonly TValue[],
): TValue | undefined {
	const value = params.get(name);

	if (value === null || value.trim() === '') {
		return undefined;
	}

	const allowed = findAllowedValue(allowedValues, value);

	if (allowed === undefined) {
		throw new ValidationError(
			`Invalid query parameter "${name}". Expected one of: ${allowedValues.join(', ')}.`,
		);
	}

	return allowed;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function expectObject(value: unknown, label: string = 'request body'): Record<string, unknown> {
	if (!isJsonObject(value)) {
		throw new ValidationError(`${label} must be a JSON object.`);
	}

	return value;
}

const utf8Body = new TextDecoder('utf-8', { fatal: true });

async function parseJsonBody<TValue>(
	request: Request,
	validator: (payload: unknown) => TValue,
): Promise<TValue> {
	const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();

	if (
		mediaType !== undefined &&
		mediaType !== 'application/json' &&
		!/^application\/[a-z0-9!#$&^_.+-]+\+json$/.test(mediaType)
	) {
		throw new HttpError(415, 'Content-Type must identify a JSON body.');
	}

	let payload: unknown;

	try {
		payload = JSON.parse(utf8Body.decode(await request.arrayBuffer()));
	} catch {
		throw new BadRequestError('Request body must be valid JSON.');
	}

	return validator(payload);
}

function readRequiredString(
	payload: Record<string, unknown>,
	field: string,
	options: { minLength?: number; maxLength?: number; pattern?: RegExp } = {},
): string {
	const value = payload[field];

	if (typeof value !== 'string' || value.trim() === '') {
		throw new ValidationError(`"${field}" is required and must be a string.`);
	}

	const trimmed = value.trim();

	if (trimmed.includes('\0')) {
		throw new ValidationError(`"${field}" must not contain a NUL character.`);
	}

	if (!trimmed.isWellFormed()) {
		throw new ValidationError(`"${field}" must be well-formed Unicode.`);
	}

	if (options.minLength !== undefined && trimmed.length < options.minLength) {
		throw new ValidationError(`"${field}" must be at least ${options.minLength} characters.`);
	}

	if (options.maxLength !== undefined && trimmed.length > options.maxLength) {
		throw new ValidationError(`"${field}" must be at most ${options.maxLength} characters.`);
	}

	if (options.pattern && !options.pattern.test(trimmed)) {
		throw new ValidationError(`"${field}" has an invalid format.`);
	}

	return trimmed;
}

function readOptionalString(
	payload: Record<string, unknown>,
	field: string,
	options: { minLength?: number; maxLength?: number; pattern?: RegExp } = {},
): string | undefined {
	if (!(field in payload) || payload[field] === undefined) {
		return undefined;
	}

	return readRequiredString(payload, field, options);
}

function readRequiredEnum<TValue extends string>(
	payload: Record<string, unknown>,
	field: string,
	allowedValues: readonly TValue[],
): TValue {
	const value = readRequiredString(payload, field);

	const allowed = findAllowedValue(allowedValues, value);

	if (allowed === undefined) {
		throw new ValidationError(`"${field}" must be one of: ${allowedValues.join(', ')}.`);
	}

	return allowed;
}

function readOptionalEnum<TValue extends string>(
	payload: Record<string, unknown>,
	field: string,
	allowedValues: readonly TValue[],
): TValue | undefined {
	if (!(field in payload) || payload[field] === undefined) {
		return undefined;
	}

	return readRequiredEnum(payload, field, allowedValues);
}

function readRequiredPositiveInt(payload: Record<string, unknown>, field: string): number {
	const rule = positiveIntegerRule();

	const value = rule.normalize(payload[field]);

	if (value === undefined || rule(field, payload[field], payload) !== undefined) {
		throw new ValidationError(`"${field}" is required and must be a positive integer.`);
	}

	return value;
}

function readOptionalPositiveInt(
	payload: Record<string, unknown>,
	field: string,
): number | undefined {
	if (!(field in payload) || payload[field] === undefined) {
		return undefined;
	}

	return readRequiredPositiveInt(payload, field);
}

function parsePositiveIntParam(value: string, name: string = 'id'): number {
	const parsed = Number(value);

	if (!/^[0-9]+$/.test(value.trim()) || !Number.isSafeInteger(parsed) || parsed <= 0) {
		throw new ValidationError(`Invalid ${name}. Expected a positive integer.`);
	}

	return parsed;
}

export {
	buildRequestCacheKey,
	expectObject,
	getQueryParams,
	parseJsonBody,
	parseOptionalBooleanQueryParam,
	parseOptionalEnumQueryParam,
	parseOptionalPositiveIntQueryParam,
	parsePositiveIntParam,
	readOptionalEnum,
	readOptionalPositiveInt,
	readOptionalString,
	readRequiredEnum,
	readRequiredPositiveInt,
	readRequiredString,
};
