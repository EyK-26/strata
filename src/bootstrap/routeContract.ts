import { sessionBrowserCookieName } from '#core/auth/sessionCookie';
import type { FormRequestClass } from '#core/http/formRequest';
import { DEFAULT_PER_PAGE, MAX_PER_PAGE } from '#core/http/pagination';
import { paginatedResourceSchema } from '#core/http/resources';
import type {
	OpenApiOperation,
	OpenApiParameter,
	OpenApiSchema,
	RegisteredRoute,
	RouteCredentials,
	RouteDescription,
	RouteModelContract,
} from '#core/openapi/registeredRoute';

import type { HttpPersistenceOptions } from './persistenceContracts';

interface HttpRouteContract extends OpenApiOperation {
	/** Reuse the same class that validates the incoming JSON. */
	readonly body?: Pick<FormRequestClass, 'schema'>;
	/** Reuse the same class that validates the query. */
	readonly query?: Readonly<{ schema?: OpenApiSchema }>;
	/** Set to false when the handler accepts an absent JSON body. */
	readonly bodyRequired?: boolean;
	/** Narrow the kernel's credential alternatives when the handler requires a specific source. */
	readonly credentialSources?: readonly ('bearer' | 'basic' | 'session')[];
	/** Declare the query accepted by parsePaginationQuery. */
	readonly pagination?: boolean;
	/** Use the schema from the same serializer returned by the handler. */
	readonly resource?: Readonly<{ schema: OpenApiSchema }>;
	readonly status?: number;
	/** The success response carries the `ETag` of the record it shows. */
	readonly etag?: boolean;
}

const ETAG_HEADERS = {
	ETag: { description: 'ETag of the record as stored.', schema: { type: 'string' } },
};

const contractKey = Symbol.for('@getstrata/route-contract');

const modelContractKey = Symbol.for('@getstrata/route-model-contract');

const descriptionKey = Symbol.for('@getstrata/route-description');

/**
 * Copy diagnostics, rejecting executable/cyclic metadata before it reaches a registry.
 * The copy keeps the input's JSON shape, which the public overload states; the implementation
 * builds it structurally and so works on `unknown`.
 */
function immutableCopy<T>(value: T): T;
function immutableCopy(value: unknown, ancestors?: Set<object>): unknown;
function immutableCopy(value: unknown, ancestors = new Set<object>()): unknown {
	if (value === null || typeof value !== 'object') {
		if (
			typeof value === 'function' ||
			typeof value === 'symbol' ||
			typeof value === 'bigint' ||
			(typeof value === 'number' && !Number.isFinite(value))
		) {
			throw new Error('Route metadata must contain only JSON values');
		}

		return value;
	}

	if (ancestors.has(value)) {
		throw new Error('Route metadata must not contain cycles');
	}

	if (
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) !== Object.prototype &&
		Object.getPrototypeOf(value) !== null
	) {
		throw new Error('Route metadata must contain only JSON objects');
	}

	ancestors.add(value);
	const copy = Array.isArray(value)
		? value.map((entry) => immutableCopy(entry, ancestors))
		: Object.fromEntries(
				Object.entries(value).map(([key, entry]) => [key, immutableCopy(entry, ancestors)]),
			);

	ancestors.delete(value);

	return Object.freeze(copy);
}

type RouteContract = Pick<RegisteredRoute, 'openApi' | 'credentials'>;

function readRouteContract(
	handler: unknown,
): (RouteContract & Pick<RegisteredRoute, 'model' | 'declared'>) | undefined {
	if (typeof handler !== 'function') {
		return undefined;
	}

	const contract: RouteContract | undefined = Object.getOwnPropertyDescriptor(
		handler,
		contractKey,
	)?.value;

	const model: RouteModelContract | undefined = Object.getOwnPropertyDescriptor(
		handler,
		modelContractKey,
	)?.value;

	const declared: RouteDescription | undefined = Object.getOwnPropertyDescriptor(
		handler,
		descriptionKey,
	)?.value;

	return model || declared
		? { ...contract, ...(model ? { model } : {}), ...(declared ? { declared } : {}) }
		: contract;
}

function recordRouteDescription<T extends object>(handler: T, declared: RouteDescription): T {
	return Object.defineProperty(handler, descriptionKey, { value: immutableCopy(declared) });
}

function recordModelRouteContract<T extends object>(handler: T, model: RouteModelContract): T {
	return Object.defineProperty(handler, modelContractKey, { value: Object.freeze({ ...model }) });
}

const PAGINATION_PARAMETERS: readonly OpenApiParameter[] = [
	{
		name: 'page',
		in: 'query',
		schema: { type: 'integer', minimum: 1, default: 1, maximum: Number.MAX_SAFE_INTEGER },
	},
	{
		name: 'per_page',
		in: 'query',
		schema: { type: 'integer', minimum: 1, default: DEFAULT_PER_PAGE, maximum: MAX_PER_PAGE },
	},
];

/** One query parameter per field of a query class's object schema. */
function queryClassParameters(schema: OpenApiSchema | undefined): OpenApiParameter[] {
	const { properties, required: names } = Object(schema);

	const required = new Set<unknown>(names);

	return Object.entries(Object(properties)).map(([name, property]) => ({
		name,
		in: 'query',
		...(required.has(name) ? { required: true } : {}),
		schema: queryValueSchema(property),
	}));
}

/**
 * A query holds text: it cannot carry `null`, and a field whose rules name no type is a string.
 * The constraints of its rules are read as one schema.
 */
function queryValueSchema(schema: unknown): OpenApiSchema {
	const { anyOf, allOf = [], ...own } = Object(schema);

	if (Array.isArray(anyOf)) {
		return queryValueSchema(anyOf.find((branch) => branch.type !== 'null'));
	}

	return Object.assign({ type: 'string' }, ...allOf, own);
}

function recordRouteContract(
	handler: object,
	/** An opaque token identifies its user here. */
	admitsTokens: boolean,
	http: HttpPersistenceOptions | undefined,
	declared: HttpRouteContract | undefined,
	inherited: unknown,
	/** Only a member of the workspace is admitted. */
	member: boolean,
): void {
	const previous = readRouteContract(inherited);

	const {
		body,
		bodyRequired,
		query,
		credentialSources,
		pagination,
		resource,
		status,
		etag,
		...metadata
	} = declared ?? {};

	const openApi: OpenApiOperation = { ...previous?.openApi, ...metadata };

	if (body) {
		const schema = body.schema;

		if (schema === undefined || metadata.requestBody !== undefined) {
			throw new TypeError(
				'OpenAPI body requires a FormRequest schema and cannot be combined with requestBody.',
			);
		}

		openApi.requestBody = {
			required: bodyRequired ?? true,
			content: { 'application/json': { schema } },
		};
		openApi.responses = {
			'400': { description: 'Malformed JSON request' },
			'415': { description: 'Unsupported request media type' },
			'422': {
				description: 'Request validation failed',
				content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
			},
			...openApi.responses,
		};
	} else if (bodyRequired !== undefined) {
		throw new TypeError('OpenAPI bodyRequired requires a body declaration.');
	}

	// Of two parameters with one name the author's wins, then the query class's.
	const parameters = new Map(
		[
			...(pagination ? PAGINATION_PARAMETERS : []),
			...queryClassParameters(query?.schema),
			...(openApi.parameters ?? []),
		].map((entry) => [`${entry.in} ${entry.name}`, entry]),
	);

	if (parameters.size) {
		openApi.parameters = [...parameters.values()];
	}

	if (pagination) {
		openApi.responses = {
			'400': { description: 'Invalid pagination query' },
			...openApi.responses,
		};
	}

	if (query) {
		openApi.responses = {
			'422': { description: 'Request validation failed' },
			...openApi.responses,
		};
	}

	if (resource) {
		const success = status ?? 200;

		const schema = pagination ? paginatedResourceSchema(resource.schema) : resource.schema;

		if (
			!Number.isInteger(success) ||
			success < 200 ||
			success > 299 ||
			success === 204 ||
			success === 205
		) {
			throw new TypeError(
				'OpenAPI JSON resources need a success status that permits a response body.',
			);
		}

		openApi.responses = {
			...openApi.responses,
			[success]: {
				description: 'Successful response',
				...openApi.responses?.[success],
				content: { 'application/json': { schema } },
				...(etag ? { headers: { ...ETAG_HEADERS, ...openApi.responses?.[success]?.headers } } : {}),
			},
		};
	} else if (status !== undefined) {
		throw new TypeError(
			'Declare a status under OpenAPI responses for routes without a JSON resource.',
		);
	}

	const cookie = http?.invalidSessionCookie?.name;

	const csrf = http?.csrf?.token?.cookieName;

	const accepts = (source: 'bearer' | 'basic' | 'session') =>
		credentialSources === undefined || credentialSources.includes(source);

	const credentials: RouteCredentials = {
		bearer: accepts('bearer') && admitsTokens && http?.features?.tokenEnabled !== false,
		basic: accepts('basic') && http?.features?.basicEnabled,
		sessionCookies:
			!accepts('session') || http?.features?.sessionEnabled === false || !cookie
				? undefined
				: cookieNames(cookie),
		csrfCookies: csrf ? cookieNames(csrf) : undefined,
		workspace: http?.tenancy !== 'rls' ? undefined : member ? 'required' : 'account',
	};

	Object.defineProperty(handler, contractKey, {
		value: immutableCopy({
			...(Object.keys(openApi).length ? { openApi } : {}),
			...(http ? { credentials } : {}),
		}),
	});

	if (previous?.model) {
		recordModelRouteContract(handler, previous.model);
	}

	if (previous?.declared) {
		recordRouteDescription(handler, previous.declared);
	}
}

function cookieNames(browserName: string): NonNullable<RouteCredentials['sessionCookies']> {
	const base = browserName.replace(/^__Host-/, '');

	return [base, sessionBrowserCookieName(base, true)];
}

export type { HttpRouteContract };
export {
	immutableCopy,
	readRouteContract,
	recordModelRouteContract,
	recordRouteContract,
	recordRouteDescription,
};
