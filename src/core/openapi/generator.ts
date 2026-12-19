import { apiPrefix } from '../runtime/appKeyPrefix';

import type { OpenApiOperation, OpenApiResponse, RegisteredRoute } from './registeredRoute';

interface OpenApiConfig {
	readonly appName: string;
	readonly appUrl: string;
	readonly apiPrefix: string;
	readonly sdkClassName: string;
}

/** Environment adapter: call once at the application's composition boundary. */
function resolveOpenApiConfig(env: Readonly<Record<string, string | undefined>>): OpenApiConfig {
	const appName = env.APP_NAME?.trim() || 'Strata';

	const override = env.APP_SDK_CLASS?.trim();

	const name = appName.replace(/[^A-Za-z0-9]/g, '');

	return Object.freeze({
		appName,
		appUrl: (env.APP_URL?.trim() || 'http://localhost:3000').replace(/\/$/, ''),
		apiPrefix: apiPrefix(env),
		sdkClassName:
			override && /^[A-Za-z_][A-Za-z0-9_]*$/.test(override)
				? override
				: name
					? `${name}Client`
					: 'AppClient',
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
	readonly security?: unknown;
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

/** Only a `:` that starts a segment is a parameter; Bun reads `/files:batchGet` literally. */
function toOpenApiPath(path: string): string {
	return path.replace(/(?<=\/):([A-Za-z_][A-Za-z0-9_]*)/g, '{$1}');
}

type SecurityRequirements = NonNullable<OpenApiOperation['security']>;

function operationSecurity(route: RegisteredRoute): SecurityRequirements | undefined {
	const declared = route.openApi?.security;

	const required: SecurityRequirements[number] = {};

	if (route.middleware.includes('scim')) {
		required.scimBearerAuth = [];
	} else if (needsAuthentication(route.middleware)) {
		required.bearerAuth = [];
	}

	if (route.middleware.includes('signed')) {
		required.signedUrlAuth = [];
	}

	if (!Object.keys(required).length) {
		return (
			declared ??
			(route.middleware.includes('token:identity') ? [{ bearerAuth: [] }, {}] : undefined)
		);
	}

	// A declared alternative credential can refine the scheme. An anonymous
	// alternative cannot waive middleware that actually requires credentials.
	const alternatives = declared?.filter((alternative) => Object.keys(alternative).length);

	return alternatives?.length
		? alternatives.map((alternative) =>
				required.signedUrlAuth ? { ...alternative, signedUrlAuth: [] } : alternative,
			)
		: [required];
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
			: Object.keys(declared ?? {}).length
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

	const csrf =
		middleware.includes('csrf') &&
		!middleware.includes('csrf-exempt') &&
		BODY_MUTATING_METHODS.has(route.method.toUpperCase());

	if (
		csrf ||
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

	if (
		route.openApi?.parameters?.some((parameter) => parameter.schema !== undefined) ||
		requestMedia.some(([, media]) => media.schema !== undefined)
	) {
		responses['422'] = { description: 'Request validation failed' };
	}

	if (middleware.includes('password-confirm')) {
		responses['423'] = { description: 'Password confirmation required' };
	}

	if (middleware.includes('login') || middleware.includes('register')) {
		responses['429'] = { description: 'Too many requests' };
	}

	return { ...responses, ...declared };
}

function generateOpenApiSpec(
	routes: readonly RegisteredRoute[],
	config: OpenApiConfig = defaultOpenApiConfig,
): OpenApiSpec {
	const paths: Record<string, Record<string, unknown>> = {};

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

		if (!OPENAPI_METHODS.includes(method)) {
			continue;
		}

		const openApiPath = toOpenApiPath(route.path);

		const security = operationSecurity(route);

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
			summary: `${method} ${route.path}`,
			...route.openApi,
			...(security ? { security } : {}),
			...(tokenAccess ? { 'x-strata-token-access': tokenAccess } : {}),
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
		servers: [
			{ url: `${config.appUrl}${config.apiPrefix}`, description: `${config.appName} API` },
			{ url: config.appUrl, description: 'Root (health, metrics, SCIM)' },
		],
		paths,
		components: {
			securitySchemes: {
				bearerAuth: {
					type: 'http',
					scheme: 'bearer',
				},
				scimBearerAuth: {
					type: 'http',
					scheme: 'bearer',
				},
				signedUrlAuth: {
					type: 'apiKey',
					in: 'query',
					name: 'signature',
				},
			},
			schemas: {
				ErrorResponse: {
					type: 'object',
					properties: {
						error: { type: 'string' },
						details: { type: 'object', additionalProperties: true },
					},
					required: ['error'],
				},
				UserResource: {
					type: 'object',
					properties: {
						id: { type: 'integer' },
						name: { type: 'string' },
						email: { type: 'string' },
						platformRole: { type: 'string' },
						abilities: { type: 'array', items: { type: 'string' } },
						workspace: {
							type: 'object',
							properties: {
								id: { type: 'integer' },
								slug: { type: 'string' },
								role: { type: ['string', 'null'] },
								effectiveRole: { type: ['string', 'null'] },
							},
						},
					},
				},
				OrganizationResource: {
					type: 'object',
					properties: {
						id: { type: 'integer' },
						name: { type: 'string' },
						slug: { type: 'string' },
					},
				},
				PaginatedMeta: {
					type: 'object',
					properties: {
						page: { type: 'integer' },
						per_page: { type: 'integer' },
						total: { type: 'integer' },
						last_page: { type: 'integer' },
					},
				},
			},
		},
	};
}

function renderOpenApiDocument(spec: OpenApiSpec): string {
	return `${JSON.stringify(spec, null, 2)}\n`;
}

function toMethodName(method: string, path: string, apiPrefix: string): string {
	const relativePath = path.startsWith(apiPrefix) ? path.slice(apiPrefix.length) || '/' : path;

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

function toRequestPath(path: string, apiPrefix: string): string {
	return path.startsWith(apiPrefix) ? path.slice(apiPrefix.length) || '/' : path;
}

function renderTypeScriptSdk(
	spec: OpenApiSpec,
	prefix = defaultOpenApiConfig.apiPrefix,
	className = defaultOpenApiConfig.sdkClassName,
): string {
	const lines = [
		`export class ${className} {`,
		`  constructor(private readonly baseUrl = "${spec.servers[0]?.url ?? ''}") {}`,
		'',
		'  private async request(path: string, init: RequestInit = {}): Promise<Response> {',
		`    return await fetch(\`\${this.baseUrl}\${path}\`, init);`,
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

	for (const [path, methods] of Object.entries(spec.paths)) {
		const requestPath = toRequestPath(path, prefix);

		for (const [method, operation] of Object.entries(methods)) {
			const metadata = operationMetadata(operation);

			const headers = metadata.parameters?.filter((parameter) => parameter.in === 'header') ?? [];

			const functionName = toMethodName(method, path, prefix);

			const pathParameters =
				metadata.parameters?.filter((parameter) => parameter.in === 'path') ?? [];

			const queryParameters =
				metadata.parameters?.filter((parameter) => parameter.in === 'query') ?? [];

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
					`    let path = ${JSON.stringify(requestPath)};`,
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
				`    return await this.request("${requestPath}", { ...init, method: "${method.toUpperCase()}" });`,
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
