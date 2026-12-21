import { CSRF_HEADER } from '../http/csrfToken';
import { checksModelPrecondition, mayApplyModelEtag } from '../http/securedRouteModelBinding';
import { apiPrefix, appDisplayName, sdkClientClassName } from '../runtime/appKeyPrefix';

import type {
	OpenApiOperation,
	OpenApiParameter,
	OpenApiResponse,
	RegisteredRoute,
} from './registeredRoute';
import { sdkQueryComponent, sdkQuerySerialization, sdkStructuredQuery } from './sdkQuery';
import { sdkFormShape, sdkProperty, sdkSchemaType } from './sdkSchema';

interface OpenApiConfig {
	readonly appName: string;
	readonly apiPrefix: string;
	readonly sdkClassName: string;
}

/** Environment adapter: call once at the application's composition boundary. */
function resolveOpenApiConfig(env: Readonly<Record<string, string | undefined>>): OpenApiConfig {
	return Object.freeze({
		appName: appDisplayName(env),
		apiPrefix: apiPrefix(env),
		sdkClassName: sdkClientClassName(env),
	});
}

const defaultOpenApiConfig = resolveOpenApiConfig({});

interface OpenApiSpec {
	openapi: string;
	info: { title: string; version: string };
	servers: Array<{ url: string; description?: string }>;
	paths: Record<string, Record<string, unknown>>;
	components: {
		securitySchemes: Record<string, unknown>;
		schemas?: Record<string, unknown>;
	};
}

/** The operation fields SDK generation reads. */
interface OperationMetadata {
	readonly parameters?: ReadonlyArray<{
		readonly name: string;
		readonly in: string;
		readonly required?: boolean;
		readonly schema?: unknown;
		readonly style?: unknown;
		readonly explode?: unknown;
		readonly allowReserved?: unknown;
	}>;
	readonly requestBody?: OpenApiOperation['requestBody'];
	readonly operationId?: unknown;
	readonly responses?: unknown;
	readonly security?: OpenApiOperation['security'];
}

/**
 * Spec operations are typed `unknown` because callers may pass any OpenAPI document; SDK
 * generation reads them as OpenAPI operation objects, as it always has (no validation here).
 */
function operationMetadata(operation: unknown): OperationMetadata {
	return operation as OperationMetadata;
}

const OPENAPI_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'TRACE'];

const BODY_MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function isJsonMediaType(type: string): boolean {
	const mediaType = type.split(';', 1)[0]?.trim().toLowerCase();

	return mediaType === 'application/json' || mediaType?.endsWith('+json') === true;
}

const DEFAULT_RESPONSES = {
	default: { description: 'Response from the handler' },
};

const POSITIVE_INTEGER = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };

const ETAG = {
	description: 'ETag for this representation.',
	schema: { type: 'string' },
};

/** Only a `:` that starts a segment is a parameter; Bun reads `/files:batchGet` literally. */
function toOpenApiPath(path: string): string {
	return path.replace(/(?<=\/):([^/]+)/g, '{$1}');
}

type SecurityRequirements = NonNullable<OpenApiOperation['security']>;

const BEARER_SCHEME = { type: 'http', scheme: 'bearer' };

const SECURITY_SCHEMES: Readonly<Record<string, unknown>> = {
	bearerAuth: BEARER_SCHEME,
	basicAuth: { type: 'http', scheme: 'basic' },
	scimBearerAuth: BEARER_SCHEME,
	metricsBearerAuth: {
		...BEARER_SCHEME,
		description: 'Metrics scrape credential configured by the application.',
	},
	signedUrlAuth: { type: 'apiKey', in: 'query', name: 'signature' },
	csrfHeader: {
		type: 'apiKey',
		in: 'header',
		name: CSRF_HEADER,
		description:
			'Submit the application CSRF token with the CSRF cookie and same-origin Origin header.',
	},
};

function csrfProtected(route: RegisteredRoute): boolean {
	return (
		route.middleware.includes('csrf') &&
		!route.middleware.includes('csrf-exempt') &&
		BODY_MUTATING_METHODS.has(route.method.toUpperCase())
	);
}

function cookieScheme(
	schemes: Record<string, unknown>,
	key: string,
	name: string,
	description: string,
): void {
	const definition = { type: 'apiKey', in: 'cookie', name, description };

	if (schemes[key] && JSON.stringify(schemes[key]) !== JSON.stringify(definition)) {
		throw new Error(`OpenAPI routes disagree on security scheme ${key}.`);
	}

	schemes[key] = definition;
}

function cookieRequirements(
	route: RegisteredRoute,
	authenticated: boolean,
	csrf: boolean,
	schemes: Record<string, unknown>,
): SecurityRequirements {
	const sessions = authenticated ? route.credentials?.sessionCookies : undefined;

	const tokens = csrf ? route.credentials?.csrfCookies : undefined;

	if (!sessions && !tokens) {
		return [];
	}

	return (['Development', 'Production'] as const).map((environment, index) => {
		const required: SecurityRequirements[number] = {};

		const session = sessions?.[index];

		const token = tokens?.[index];

		if (session) {
			const key = `sessionCookie${environment}`;

			cookieScheme(schemes, key, session, `${environment} browser session.`);
			required[key] = [];
		}

		if (token) {
			const key = `csrfCookie${environment}`;

			cookieScheme(schemes, key, token, `${environment} browser CSRF cookie.`);
			required[key] = [];
			required.csrfHeader = [];
		}

		return required;
	});
}

function operationSecurity(
	route: RegisteredRoute,
	schemes: Record<string, unknown>,
): SecurityRequirements | undefined {
	const declared = route.openApi?.security;

	const authenticated = needsAuthentication(route.middleware);

	const signed = route.middleware.includes('signed');

	if (route.middleware.includes('scim')) {
		return [{ scimBearerAuth: [], ...(signed ? { signedUrlAuth: [] } : {}) }];
	}

	const csrf = csrfProtected(route);

	const optionalToken = route.middleware.includes('token:identity');

	const credentials = route.credentials;

	let alternatives: SecurityRequirements = [];

	if (credentials && (authenticated || csrf || optionalToken)) {
		if (credentials.bearer && (authenticated || !route.middleware.includes('guest'))) {
			alternatives.push({ bearerAuth: [] });
		}

		if (credentials.basic && (authenticated || !route.middleware.includes('guest'))) {
			alternatives.push({ basicAuth: [] });
		}

		alternatives.push(...cookieRequirements(route, authenticated, csrf, schemes));

		if (!authenticated && !csrf && optionalToken && alternatives.length) {
			alternatives.push({});
		}
	} else if (authenticated) {
		alternatives = declared?.filter((alternative) => Object.keys(alternative).length) ?? [];

		if (!alternatives.length) {
			alternatives.push({ bearerAuth: [] });
		}
	} else {
		alternatives = declared ?? (!credentials && optionalToken ? [{ bearerAuth: [] }, {}] : []);
	}

	if (signed) {
		return (alternatives.length ? alternatives : [{}]).map((alternative) => ({
			...alternative,
			signedUrlAuth: [],
		}));
	}

	return alternatives.length || declared !== undefined ? alternatives : undefined;
}

function operationParameters(route: RegisteredRoute, path: string): OpenApiParameter[] {
	const parameters = [...(route.openApi?.parameters ?? [])];

	const model = route.model;

	const method = route.method.toUpperCase();

	const addContract = (parameter: OpenApiParameter) => {
		const index = parameters.findIndex(
			(entry) =>
				entry.in === parameter.in &&
				(parameter.in === 'header'
					? entry.name.toLowerCase() === parameter.name.toLowerCase()
					: entry.name === parameter.name),
		);

		if (index === -1) {
			parameters.push(parameter);
		} else {
			parameters[index] = { ...parameters[index], ...parameter };
		}
	};

	if (model) {
		addContract({
			name: model.parameter,
			in: 'path',
			required: true,
			schema: model.keyType === 'string' ? { type: 'string', minLength: 1 } : POSITIVE_INTEGER,
		});

		if (model.etagEnabled && checksModelPrecondition(model, method)) {
			addContract({
				name: 'If-Match',
				in: 'header',
				required: model.requireIfMatch ?? !route.middleware.includes('web'),
				description: 'Strong row ETag from the current resource, or * to require existence.',
				schema: { type: 'string' },
			});
			addContract({
				name: 'If-None-Match',
				in: 'header',
				required: false,
				description: 'Reject the write if the existing row matches this validator.',
				schema: { type: 'string' },
			});
		}

		if (model.etagEnabled && mayApplyModelEtag(model, method)) {
			addContract({
				name: 'If-Match',
				in: 'header',
				required: false,
				description: 'Require a current strong ETag before returning the selected representation.',
				schema: { type: 'string' },
			});
			addContract({
				name: 'If-None-Match',
				in: 'header',
				required: false,
				description: 'Previously received resource ETag.',
				schema: { type: 'string' },
			});
		}
	}

	const seen = new Set(
		parameters.filter(({ in: location }) => location === 'path').map(({ name }) => name),
	);

	for (const match of path.matchAll(/\{([^{}]+)\}/g)) {
		const name = match[1];

		if (name && !seen.has(name)) {
			parameters.push({ name, in: 'path', required: true, schema: { type: 'string' } });
			seen.add(name);
		}
	}

	if (route.middleware.includes('signed')) {
		addContract({
			name: 'expires',
			in: 'query',
			required: true,
			description: 'Unix expiry from the issued signed URL.',
			schema: POSITIVE_INTEGER,
		});
	}

	return parameters;
}

function needsAuthentication(middleware: readonly string[]): boolean {
	return middleware.includes('authenticated') || middleware.includes('password-confirm');
}

function operationResponses(route: RegisteredRoute): Record<string, OpenApiResponse> {
	const declared = route.openApi?.responses;

	const status = route.responseStatus;

	const responses: Record<string, OpenApiResponse> =
		status !== undefined && status >= 100 && status <= 599
			? { [status]: { description: 'Declared response' } }
			: Object.keys(declared ?? {}).some((key) => key === 'default' || /^[23]/.test(key))
				? {}
				: structuredClone(DEFAULT_RESPONSES);

	const middleware = route.middleware;

	if (needsAuthentication(middleware) || middleware.includes('scim')) {
		responses['401'] = { description: 'Unauthorized' };
	}

	if (
		csrfProtected(route) ||
		middleware.some(
			(policy) =>
				policy === 'verified' ||
				policy === 'signed' ||
				policy === 'admin' ||
				(policy === 'token:denied' && needsAuthentication(middleware)) ||
				policy.startsWith('ability:') ||
				policy.startsWith('policy:'),
		)
	) {
		responses['403'] = { description: 'Forbidden' };
	}

	if (middleware.includes('password-confirm')) {
		responses['423'] = { description: 'Password confirmation required' };
	}

	if (
		middleware.some(
			(label) => label === 'login' || label === 'register' || label.startsWith('throttle:'),
		)
	) {
		responses['429'] = { description: 'Too many requests' };
	}

	if (route.model) {
		responses['422'] = {
			description: 'Request validation failed',
			content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
		};
	}

	const model = route.model;

	const method = route.method.toUpperCase();

	if (model) {
		responses['404'] = { description: 'Record not found' };

		if (model.conceal === false) {
			responses['403'] ??= { description: 'Forbidden' };
		}

		if (model.etagEnabled && checksModelPrecondition(model, method)) {
			responses['412'] = {
				description:
					(model.requireIfMatch ?? !middleware.includes('web'))
						? 'Precondition failed or required If-Match header is missing'
						: 'Precondition failed',
			};
		}
	}

	const combined = { ...responses, ...declared };

	if (model?.etagEnabled && mayApplyModelEtag(model, method) && (status ?? 200) === 200) {
		const successful = combined['200'] ?? combined['2XX'] ?? { description: 'Successful response' };

		combined['200'] = { ...successful, headers: { ETag: ETAG, ...successful.headers } };

		const notModified = combined['304'] ?? { description: 'Not modified' };

		combined['304'] = {
			...notModified,
			headers: { ETag: ETAG, ...notModified.headers },
		};
		combined['412'] ??= { description: 'If-Match precondition failed' };
	}

	return combined;
}

function generateOpenApiSpec(
	routes: readonly RegisteredRoute[],
	config: OpenApiConfig = defaultOpenApiConfig,
): OpenApiSpec {
	const paths: Record<string, Record<string, unknown>> = {};

	const availableSchemes = { ...SECURITY_SCHEMES };

	const securitySchemes: Record<string, unknown> = {};

	// Bun direct/native handlers accept every method. OpenAPI describes only its standard
	// operations; explicit per-method contracts override the wildcard defaults below.
	const expanded = routes.flatMap((route) =>
		route.method === '*'
			? OPENAPI_METHODS.map((method) => ({
					...route,
					method,
					openApi: undefined,
				}))
			: [],
	);

	for (const route of [...expanded, ...routes.filter((route) => route.method !== '*')]) {
		const method = route.method.toUpperCase();

		if (route.implicitHead || !OPENAPI_METHODS.includes(method)) {
			continue;
		}

		const openApiPath = toOpenApiPath(route.path);

		const security = operationSecurity(route, availableSchemes);

		const parameters = operationParameters(route, openApiPath);

		for (const requirement of security ?? []) {
			for (const key of Object.keys(requirement)) {
				if (Object.hasOwn(availableSchemes, key)) {
					securitySchemes[key] = availableSchemes[key];
				}
			}
		}

		const middleware = route.middleware.filter(
			(policy) => policy !== 'global' && policy !== 'api' && policy !== 'web',
		);

		const ability = middleware.find((policy) => policy.startsWith('ability:'))?.slice(8);

		const tokenAccess = ability
			? { ability }
			: middleware.includes('token:identity')
				? 'identity'
				: middleware.includes('token:denied')
					? 'denied'
					: undefined;

		paths[openApiPath] ??= {};
		paths[openApiPath][method.toLowerCase()] = {
			...route.openApi,
			...(parameters.length ? { parameters } : {}),
			...(security ? { security } : {}),
			...(tokenAccess && (tokenAccess === 'denied' || route.credentials?.bearer !== false)
				? { 'x-strata-token-access': tokenAccess }
				: {}),
			...(route.credentials?.workspace
				? { 'x-strata-workspace': route.credentials.workspace }
				: {}),
			...(middleware.length ? { 'x-strata-middleware': middleware } : {}),
			responses: operationResponses(route),
		};
	}

	return {
		openapi: '3.1.0',
		info: {
			title: `${config.appName} API`,
			version: '1.0.0',
		},
		servers: [{ url: '/', description: `${config.appName} API` }],
		paths,
		components: {
			securitySchemes,
			schemas: {
				ErrorResponse: {
					type: 'object',
					properties: {
						error: { type: 'string' },
						details: { type: 'object', additionalProperties: true },
					},
					required: ['error'],
				},
			},
		},
	};
}

function renderOpenApiDocument(spec: OpenApiSpec): string {
	return `${JSON.stringify(spec, null, 2)}\n`;
}

function toMethodName(method: string, path: string, apiPrefix: string): string {
	const relativePath =
		path === apiPrefix || path.startsWith(`${apiPrefix}/`)
			? path.slice(apiPrefix.length) || '/'
			: path;

	const segments = relativePath
		.replace(/\{|\}/g, '')
		.split('/')
		.filter(Boolean)
		.flatMap((segment) => segment.split('-'))
		.map((segment) => segment.replace(/[^a-zA-Z0-9]/g, ''))
		.filter(Boolean)
		.map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1));

	return `${method.toLowerCase()}${segments.join('')}`;
}

function sdkQueryParameters(metadata: OperationMetadata, spec: OpenApiSpec, operation: string) {
	const parameters = metadata.parameters?.filter((parameter) => parameter.in === 'query') ?? [];

	const requirements = metadata.security ?? [];

	const authNames = new Set<string>();

	for (const [key, scheme] of Object.entries(spec.components.securitySchemes)) {
		if (
			!requirements.some((requirement) => Object.hasOwn(requirement, key)) ||
			!scheme ||
			typeof scheme !== 'object' ||
			!('in' in scheme) ||
			scheme.in !== 'query' ||
			!('name' in scheme) ||
			typeof scheme.name !== 'string'
		) {
			continue;
		}

		authNames.add(scheme.name);

		if (parameters.some((parameter) => parameter.name === scheme.name)) {
			continue;
		}

		parameters.push({
			name: scheme.name,
			in: 'query',
			required: requirements.every((requirement) => Object.hasOwn(requirement, key)),
			schema: { type: 'string' },
		});
	}

	return parameters.map((parameter) => {
		const serialization = sdkQuerySerialization(parameter, spec.components.schemas, operation);

		if (serialization !== 'scalar' && authNames.has(parameter.name)) {
			throw new Error(
				`Cannot generate TypeScript SDK for ${operation} query parameter ${JSON.stringify(parameter.name)}: query authentication requires a scalar parameter.`,
			);
		}

		return { ...parameter, serialization };
	});
}

const sdkMembers = {
	baseUrl: 'baseUrl',
	constructor: 'constructor',
	operationContracts: 'operationContracts',
	request: 'request',
} as const;

function sdkOperations(spec: OpenApiSpec, prefix: string) {
	return Object.entries(spec.paths).flatMap(([path, methods]) =>
		Object.entries(methods)
			.filter(([method]) => OPENAPI_METHODS.includes(method.toUpperCase()))
			.map(([method, operation]) => {
				const metadata = operationMetadata(operation);

				const explicit =
					typeof metadata.operationId === 'string' &&
					/^[A-Za-z_$][\w$]*$/.test(metadata.operationId);

				return {
					path,
					method,
					operation,
					metadata,
					explicit,
					preferred: explicit ? metadata.operationId : toMethodName(method, path, prefix),
				};
			}),
	);
}

function sdkNames(operations: ReturnType<typeof sdkOperations>): Map<object, string> {
	const names = new Map<object, string>();

	// Keep the inherited Object members and keep instances from becoming thenables.
	const used = new Set([
		...Object.getOwnPropertyNames(Object.prototype),
		...Object.values(sdkMembers),
		'then',
	]);

	const preferredNames = new Set(operations.map((operation) => operation.preferred));

	for (const operation of [
		...operations.filter(({ explicit }) => explicit),
		...operations.filter(({ explicit }) => !explicit),
	]) {
		const { preferred } = operation;

		let name = preferred;

		if (used.has(name)) {
			let suffix = 2;

			do {
				name = `${preferred}${suffix++}`;
			} while (used.has(name) || preferredNames.has(name));
		}

		used.add(name);
		names.set(operation, name);
	}

	return names;
}

function sdkBody(metadata: OperationMetadata, spec: OpenApiSpec, operation: string) {
	const body = metadata.requestBody;

	const entries = Object.entries(body?.content ?? {});

	const defaultMediaType =
		entries.find(([mediaType]) => mediaType === 'application/json')?.[0] ?? entries[0]?.[0];

	if (!defaultMediaType) {
		return undefined;
	}

	const required = body?.required === true;

	const variants = entries.map(([mediaType, mediaContract]) => {
		const raw = mediaContract['x-strata-raw-body'];

		const json = !raw && isJsonMediaType(mediaType);

		const urlEncoded =
			!raw &&
			mediaType.split(';', 1)[0]?.trim().toLowerCase() === 'application/x-www-form-urlencoded';

		if (urlEncoded) {
			const label = `Cannot generate TypeScript SDK for ${operation} ${mediaType} body`;

			if (Object.keys(mediaContract.encoding ?? {}).length) {
				throw new Error(`${label}: custom field encoding requires x-strata-raw-body.`);
			}

			if (sdkFormShape(mediaContract.schema, spec.components.schemas ?? {}) !== 'object') {
				throw new Error(
					`${label}: expected an object with scalar fields. Use x-strata-raw-body for caller-encoded bytes.`,
				);
			}
		}

		const type =
			json || urlEncoded
				? sdkSchemaType(mediaContract.schema, spec.components.schemas)
				: mediaType === 'multipart/form-data'
					? 'globalThis.FormData'
					: 'globalThis.BodyInit';

		const media = JSON.stringify(mediaType);

		const condition = `contentType === ${media}${mediaType === defaultMediaType ? ' || contentType === undefined' : ''}`;

		const encoded = urlEncoded
			? 'form'
			: json
				? 'globalThis.JSON.stringify(init.body)'
				: 'init.body';

		const header =
			mediaType === 'multipart/form-data'
				? '      headers.delete("Content-Type");'
				: `      headers.set("Content-Type", ${media});`;

		return {
			type: `{ body${required ? '' : '?'}: ${type}; contentType${mediaType === defaultMediaType ? '?' : ''}: ${media} }`,
			render: [
				`    if (init.body !== undefined && (${condition})) {`,
				header,
				...(urlEncoded
					? [
							'      if (!init.body || typeof init.body !== "object" || globalThis.Array.isArray(init.body)) {',
							'        throw new globalThis.TypeError("Expected an object for the URL-encoded body");',
							'      }',
							'      const form = new globalThis.URLSearchParams();',
							'      for (const [name, value] of globalThis.Object.entries(init.body)) {',
							'        if (value === undefined) continue;',
							'        if (value !== null && typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {',
							'          throw new globalThis.TypeError("Expected a scalar value in URL-encoded body field " + name);',
							'        }',
							'        form.append(name, globalThis.String(value));',
							'      }',
						]
					: []),
				`      return await this.${sdkMembers.request}(path, { ...requestInit, headers, method, body: ${encoded} });`,
				'    }',
			],
		};
	});

	return {
		required,
		type: `(${variants.map(({ type }) => type).join(' | ')})`,
		render: [
			...(required
				? ['    if (body === undefined) throw new globalThis.TypeError("Required operation body");']
				: []),
			...variants.flatMap(({ render }) => render),
		],
	};
}

function renderTypeScriptSdk(
	spec: OpenApiSpec,
	prefix = defaultOpenApiConfig.apiPrefix,
	className = defaultOpenApiConfig.sdkClassName,
): string {
	const lines = [
		`export class ${sdkClientClassName({ APP_SDK_CLASS: className })} {`,
		`  ${sdkMembers.constructor}(private readonly ${sdkMembers.baseUrl} = ${JSON.stringify(spec.servers[0]?.url ?? '')}) {}`,
		'',
		`  private async ${sdkMembers.request}(path: string, init: globalThis.RequestInit = {}): globalThis.Promise<globalThis.Response> {`,
		`    return await globalThis.fetch(\`\${this.${sdkMembers.baseUrl}.replace(/\\/+$/, "")}\${path}\`, init);`,
		'  }',
		'',
	];

	const operations = sdkOperations(spec, prefix);

	const names = sdkNames(operations);

	const contracts = new Map<string, Record<string, unknown>>();

	for (const { path, method, operation, metadata } of operations) {
		if (
			metadata.parameters ||
			metadata.requestBody ||
			metadata.operationId ||
			metadata.security !== undefined ||
			JSON.stringify(metadata.responses) !== JSON.stringify(DEFAULT_RESPONSES)
		) {
			const methods = contracts.get(path) ?? {};

			methods[method] = operation;
			contracts.set(path, methods);
		}
	}

	if (contracts.size) {
		lines.splice(
			1,
			0,
			`  static readonly ${sdkMembers.operationContracts} = ${JSON.stringify(Object.fromEntries(contracts))} as const;`,
		);
	}

	let hasStructuredQuery = false;

	for (const operation of operations) {
		const { path, method, metadata } = operation;

		const functionName = names.get(operation);

		const httpMethod = JSON.stringify(method.toUpperCase());

		const label = `${method.toUpperCase()} ${path}`;

		const headers = metadata.parameters?.filter((parameter) => parameter.in === 'header') ?? [];

		const pathParameters =
			metadata.parameters?.filter((parameter) => parameter.in === 'path') ?? [];

		const queryParameters = sdkQueryParameters(metadata, spec, label);

		const structuredQuery = queryParameters.some(({ serialization }) => serialization !== 'scalar');

		hasStructuredQuery ||= structuredQuery;

		const body = sdkBody(metadata, spec, label);

		const groups = [
			{ field: 'operationHeaders', label: 'header', parameters: headers },
			{ field: 'operationPath', label: 'path parameter', parameters: pathParameters },
			{ field: 'operationQuery', label: 'query parameter', parameters: queryParameters },
		].filter((group) => group.parameters.length);

		if (!body && !groups.length) {
			lines.push(
				`  async ${functionName}(init: globalThis.RequestInit = {}): globalThis.Promise<globalThis.Response> {`,
				`    return await this.${sdkMembers.request}(${JSON.stringify(path)}, { ...init, method: ${httpMethod} });`,
				'  }',
				'',
			);
			continue;
		}

		const parameterType = groups.map((group) => {
			const fields = group.parameters.map((parameter) => {
				const type = sdkSchemaType(parameter.schema, spec.components.schemas);

				return sdkProperty(
					parameter.name,
					type === 'unknown' ? 'string' : type,
					parameter.required === true,
				);
			});

			return `${group.field}${group.parameters.some((parameter) => parameter.required) ? '' : '?'}: { ${fields.join('; ')} }`;
		});

		const initType = [
			body ? 'globalThis.Omit<globalThis.RequestInit, "body">' : 'globalThis.RequestInit',
			...(parameterType.length ? [`{ ${parameterType.join('; ')} }`] : []),
			...(body ? [body.type] : []),
		].join(' & ');

		const required =
			body?.required ||
			groups.some((group) => group.parameters.some((parameter) => parameter.required));

		const destructured = [
			...groups.map((group) => `${group.field}: _${group.field}`),
			...(body ? [body.required ? 'body' : 'body: _body', 'contentType'] : []),
		];

		const parameter = (field: string, name: string) => `init.${field}?.[${JSON.stringify(name)}]`;

		const hasParameter = (field: string, name: string) =>
			`init.${field} && globalThis.Object.prototype.hasOwnProperty.call(init.${field}, ${JSON.stringify(name)}) && ${parameter(field, name)} !== undefined`;

		const queryOwners = queryParameters
			.filter(
				({ serialization }) => serialization !== 'properties' && serialization !== 'deepObject',
			)
			.map(({ name }) => [sdkQueryComponent(name), name]);

		const renderQuery = structuredQuery
			? [
					'    const query: string[] = [];',
					`    const queryOwners = new globalThis.Map<string, string>(${JSON.stringify(queryOwners)});`,
					...queryParameters.map(
						({ name, serialization, required }) =>
							`    if (${hasParameter('operationQuery', name)}) this.#appendQuery(query, queryOwners, ${JSON.stringify(name)}, ${parameter('operationQuery', name)}, ${JSON.stringify(serialization)}, ${required === true});`,
					),
					"    if (query.length) path += '?' + query.join('&');",
				]
			: [
					'    const query = new globalThis.URLSearchParams();',
					...queryParameters.map(
						({ name }) =>
							`    if (${hasParameter('operationQuery', name)}) query.set(${JSON.stringify(name)}, globalThis.String(${parameter('operationQuery', name)}));`,
					),
					"    if (query.size) path += '?' + query.toString();",
				];

		lines.push(
			`  async ${functionName}(init: ${initType}${required ? '' : ' = {}'}): globalThis.Promise<globalThis.Response> {`,
			'    const headers = new globalThis.Headers(init.headers);',
			`    ${pathParameters.length || queryParameters.length ? 'let' : 'const'} path = ${JSON.stringify(path)};`,
			...groups.flatMap((group) =>
				group.parameters
					.filter((parameter) => parameter.required)
					.map(
						({ name }) =>
							`    if (!(${hasParameter(group.field, name)})) throw new globalThis.TypeError(${JSON.stringify(`Required operation ${group.label}: ${name}`)});`,
					),
			),
			...headers.map(
				({ name }) =>
					`    if (${hasParameter('operationHeaders', name)}) headers.set(${JSON.stringify(name)}, globalThis.String(${parameter('operationHeaders', name)}));`,
			),
			...pathParameters.map(
				({ name }) =>
					`    if (${hasParameter('operationPath', name)}) path = path.replaceAll(${JSON.stringify(`{${name}}`)}, globalThis.encodeURIComponent(globalThis.String(${parameter('operationPath', name)})));`,
			),
			...(queryParameters.length ? renderQuery : []),
			`    const { ${destructured.join(', ')}, ...requestInit } = init;`,
			...(body ? [`    const method = ${httpMethod};`, ...body.render] : []),
			`    return await this.${sdkMembers.request}(path, { ...requestInit, headers, method: ${body ? 'method' : httpMethod} });`,
			'  }',
			'',
		);
	}

	if (hasStructuredQuery) {
		lines.push(...sdkStructuredQuery);
	}

	lines.push('}', '');

	return lines.join('\n');
}

export type { OpenApiConfig, OpenApiSpec };
export { generateOpenApiSpec, renderOpenApiDocument, renderTypeScriptSdk, resolveOpenApiConfig };
