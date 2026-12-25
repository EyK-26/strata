import { CSRF_HEADER } from '../http/csrfToken';
import { checksModelPrecondition, mayApplyModelEtag } from '../http/securedRouteModelBinding';
import { apiPrefix, appDisplayName } from '../runtime/appKeyPrefix';

import type {
	OpenApiOperation,
	OpenApiParameter,
	OpenApiResponse,
	RegisteredRoute,
} from './registeredRoute';
import { renderTypeScriptSdk } from './sdk';

interface OpenApiConfig {
	readonly appName: string;
	readonly apiPrefix: string;
}

/** Environment adapter: call once at the application's composition boundary. */
function resolveOpenApiConfig(env: Readonly<Record<string, string | undefined>>): OpenApiConfig {
	return Object.freeze({
		appName: appDisplayName(env),
		apiPrefix: apiPrefix(env),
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

const OPENAPI_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'TRACE'];

const BODY_MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const DEFAULT_RESPONSES = {
	default: { description: 'Response from the handler' },
};

const POSITIVE_INTEGER = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };

const ERROR_CONTENT = {
	'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } },
};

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

/** The ability a route label requires of API tokens. */
function abilityOf(label: string): string | undefined {
	return /^(?:token-)?ability:(.*)$/.exec(label)?.[1];
}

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

		if (model.etagEnabled && checksModelPrecondition(method)) {
			addContract({
				name: 'If-Match',
				in: 'header',
				required: model.requireIfMatch === true,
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
				abilityOf(policy) !== undefined ||
				policy.startsWith('policy:'),
		)
	) {
		responses['403'] = { description: 'Forbidden' };
	}

	if (middleware.includes('password-confirm')) {
		responses['423'] = { description: 'Password confirmation required' };
	}

	// The API limit covers every API route, so the document does not repeat it on each one.
	if (
		middleware.some(
			(label) =>
				label === 'login' ||
				label === 'register' ||
				(label.startsWith('throttle:') && label !== 'throttle:api'),
		)
	) {
		responses['429'] = { description: 'Too many requests' };
	}

	if (route.model) {
		responses['422'] = {
			description: 'Request validation failed',
			content: ERROR_CONTENT,
		};
	}

	const model = route.model;

	const method = route.method.toUpperCase();

	if (model) {
		responses['404'] = { description: 'Record not found' };

		if (model.conceal === false) {
			responses['403'] ??= { description: 'Forbidden' };
		}

		if (model.etagEnabled && checksModelPrecondition(method)) {
			responses['412'] = {
				description:
					model.requireIfMatch === true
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

	return describeRefusals(route, combined);
}

/** The body of every refusal; SCIM routes answer in the protocol's own shape. */
function describeRefusals(
	route: RegisteredRoute,
	responses: Record<string, OpenApiResponse>,
): Record<string, OpenApiResponse> {
	if (route.middleware.includes('scim')) {
		return responses;
	}

	return Object.fromEntries(
		Object.entries(responses).map(([status, response]) => [
			status,
			/^[45]/.test(status) && !response.content
				? { ...response, content: ERROR_CONTENT }
				: response,
		]),
	);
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
			(policy) =>
				policy !== 'global' && policy !== 'api' && policy !== 'web' && policy !== 'throttle:api',
		);

		const abilities = [...new Set(middleware.flatMap((policy) => abilityOf(policy) ?? []))];

		const tokenAccess = abilities.length
			? { abilities }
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
						error: { type: 'string', description: 'A message for people.' },
						code: { type: 'string', description: 'A stable reason, in snake case.' },
						details: { type: 'object', additionalProperties: true },
					},
					required: ['error', 'code'],
				},
			},
		},
	};
}

function renderOpenApiDocument(spec: OpenApiSpec): string {
	return `${JSON.stringify(spec, null, 2)}\n`;
}

export type { OpenApiConfig, OpenApiSpec };
export { generateOpenApiSpec, renderOpenApiDocument, renderTypeScriptSdk, resolveOpenApiConfig };
