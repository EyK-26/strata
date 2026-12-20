import { CSRF_HEADER } from '../http/csrfToken';
import { checksModelPrecondition, mayApplyModelEtag } from '../http/securedRouteModelBinding';
import { apiPrefix, appDisplayName, sdkClientClassName } from '../runtime/appKeyPrefix';

import type {
	OpenApiOperation,
	OpenApiParameter,
	OpenApiResponse,
	RegisteredRoute,
} from './registeredRoute';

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
		readonly schema?: { readonly type?: string };
	}>;
	readonly requestBody?: unknown;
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
				description: 'Current resource ETag.',
				schema: { type: 'string' },
			});
		}

		if (model.etagEnabled && mayApplyModelEtag(model, method)) {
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

	const requestMedia = Object.entries(route.openApi?.requestBody?.content ?? {});

	if (
		requestMedia.some(([type]) => {
			const mediaType = type.split(';', 1)[0]?.trim().toLowerCase();

			return mediaType === 'application/json' || mediaType?.endsWith('+json');
		})
	) {
		responses['400'] = { description: 'Malformed JSON request' };
	}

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

	if (
		route.model ||
		(!middleware.includes('scim') && requestMedia.some(([, media]) => media.schema !== undefined))
	) {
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
						? 'If-Match precondition failed or required header is missing'
						: 'If-Match precondition failed',
			};
		}
	}

	const combined = { ...responses, ...declared };

	if (model?.etagEnabled && mayApplyModelEtag(model, method)) {
		const notModified = combined['304'] ?? { description: 'Not modified' };

		combined['304'] = {
			...notModified,
			headers: { ETag: ETAG, ...notModified.headers },
		};

		const successStatuses = Object.keys(combined).filter((status) =>
			/^2(?:\d{2}|XX)$/.test(status),
		);

		for (const status of successStatuses.length ? successStatuses : ['200']) {
			const successful = combined[status] ?? { description: 'Successful response' };

			combined[status] = { ...successful, headers: { ETag: ETAG, ...successful.headers } };
		}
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

function sdkQueryParameters(metadata: OperationMetadata, spec: OpenApiSpec) {
	const parameters = metadata.parameters?.filter((parameter) => parameter.in === 'query') ?? [];

	const requirements = metadata.security ?? [];

	for (const [key, scheme] of Object.entries(spec.components.securitySchemes)) {
		if (
			!requirements.some((requirement) => Object.hasOwn(requirement, key)) ||
			!scheme ||
			typeof scheme !== 'object' ||
			!('in' in scheme) ||
			scheme.in !== 'query' ||
			!('name' in scheme) ||
			typeof scheme.name !== 'string' ||
			parameters.some((parameter) => parameter.name === scheme.name)
		) {
			continue;
		}

		parameters.push({
			name: scheme.name,
			in: 'query',
			required: requirements.every((requirement) => Object.hasOwn(requirement, key)),
			schema: { type: 'string' },
		});
	}

	return parameters;
}

function renderTypeScriptSdk(
	spec: OpenApiSpec,
	prefix = defaultOpenApiConfig.apiPrefix,
	className = defaultOpenApiConfig.sdkClassName,
): string {
	const lines = [
		`export class ${className} {`,
		`  constructor(private readonly baseUrl = ${JSON.stringify(spec.servers[0]?.url ?? '')}) {}`,
		'',
		'  private async request(path: string, init: RequestInit = {}): Promise<Response> {',
		`    return await fetch(\`\${this.baseUrl.replace(/\\/+$/, "")}\${path}\`, init);`,
		'  }',
		'',
	];

	const contracts = Object.fromEntries(
		Object.entries(spec.paths)
			.map(([path, methods]): [string, Record<string, unknown>] => [
				path,
				Object.fromEntries(
					Object.entries(methods).filter(([, value]) => {
						const operation = operationMetadata(value);

						return (
							operation.parameters ||
							operation.requestBody ||
							operation.operationId ||
							operation.security !== undefined ||
							JSON.stringify(operation.responses) !== JSON.stringify(DEFAULT_RESPONSES)
						);
					}),
				),
			])
			.filter(([, methods]) => Object.keys(methods).length),
	);

	if (Object.keys(contracts).length) {
		lines.splice(
			1,
			0,
			`  static readonly operationContracts = ${JSON.stringify(contracts)} as const;`,
		);
	}

	const methodNames = new Set(['constructor', 'request']);

	for (const [path, methods] of Object.entries(spec.paths)) {
		for (const [method, operation] of Object.entries(methods)) {
			const metadata = operationMetadata(operation);

			const headers = metadata.parameters?.filter((parameter) => parameter.in === 'header') ?? [];

			const generatedName = toMethodName(method, path, prefix);

			const preferredName =
				typeof metadata.operationId === 'string' && /^[A-Za-z_$][\w$]*$/.test(metadata.operationId)
					? metadata.operationId
					: generatedName;

			let functionName = preferredName;

			for (let suffix = 2; methodNames.has(functionName); suffix++) {
				functionName = `${preferredName}${suffix}`;
			}

			methodNames.add(functionName);

			const pathParameters =
				metadata.parameters?.filter((parameter) => parameter.in === 'path') ?? [];

			const queryParameters = sdkQueryParameters(metadata, spec);

			const groups = [
				{ field: 'operationHeaders', parameters: headers },
				{ field: 'operationPath', parameters: pathParameters },
				{ field: 'operationQuery', parameters: queryParameters },
			].filter((group) => group.parameters.length);

			if (groups.length) {
				const type = groups
					.map(
						(group) =>
							`${group.field}${group.parameters.some((parameter) => parameter.required) ? '' : '?'}: { ${group.parameters.map((parameter) => `${JSON.stringify(parameter.name)}${parameter.required ? '' : '?'}: ${parameter.schema?.type === 'integer' || parameter.schema?.type === 'number' ? 'number' : parameter.schema?.type === 'boolean' ? 'boolean' : 'string'}`).join('; ')} }`,
					)
					.join('; ');

				const required = groups.some((group) =>
					group.parameters.some((parameter) => parameter.required),
				);

				lines.push(
					`  async ${functionName}(init: RequestInit & { ${type} }${required ? '' : ' = {}'}): Promise<Response> {`,
					'    const headers = new Headers(init.headers);',
					`    let path = ${JSON.stringify(path)};`,
					...groups.flatMap((group) =>
						group.parameters
							.filter((parameter) => parameter.required)
							.map(
								(parameter) =>
									`    if (init.${group.field}?.[${JSON.stringify(parameter.name)}] === undefined) throw new TypeError(${JSON.stringify(`Required operation ${group.field === 'operationHeaders' ? 'header' : group.field === 'operationPath' ? 'path parameter' : 'query parameter'}: ${parameter.name}`)});`,
							),
					),
					...headers.map(
						(parameter) =>
							`    if (init.operationHeaders?.[${JSON.stringify(parameter.name)}] !== undefined) headers.set(${JSON.stringify(parameter.name)}, String(init.operationHeaders[${JSON.stringify(parameter.name)}]));`,
					),
					...pathParameters.map(
						(parameter) =>
							`    if (init.operationPath?.[${JSON.stringify(parameter.name)}] !== undefined) path = path.replaceAll(${JSON.stringify(`{${parameter.name}}`)}, encodeURIComponent(String(init.operationPath[${JSON.stringify(parameter.name)}])));`,
					),
					...(queryParameters.length
						? [
								'    const query = new URLSearchParams();',
								...queryParameters.map(
									(parameter) =>
										`    if (init.operationQuery?.[${JSON.stringify(parameter.name)}] !== undefined) query.set(${JSON.stringify(parameter.name)}, String(init.operationQuery[${JSON.stringify(parameter.name)}]));`,
								),
								"    if (query.size) path += '?' + query.toString();",
							]
						: []),
					`    const { ${groups.map((group) => `${group.field}: _${group.field}`).join(', ')}, ...requestInit } = init;`,
					`    return await this.request(path, { ...requestInit, headers, method: ${JSON.stringify(method.toUpperCase())} });`,
					'  }',
					'',
				);
				continue;
			}

			lines.push(
				`  async ${functionName}(init: RequestInit = {}): Promise<Response> {`,
				`    return await this.request(${JSON.stringify(path)}, { ...init, method: "${method.toUpperCase()}" });`,
				'  }',
				'',
			);
		}
	}

	lines.push('}', '');

	return lines.join('\n');
}

export type { OpenApiConfig, OpenApiSpec };
export { generateOpenApiSpec, renderOpenApiDocument, renderTypeScriptSdk, resolveOpenApiConfig };
