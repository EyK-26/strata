import { describe, expect, test } from 'bun:test';

import {
	generateOpenApiSpec,
	renderTypeScriptSdk,
	resolveOpenApiConfig,
} from '#core/openapi/generator';

import { restoreEnvVar } from '../helpers/restoreEnv';
import { record } from '../helpers/routeRules';

interface OpenApiOperation {
	summary?: string;
	security?: Array<Record<string, unknown[]>>;
	responses?: Record<string, { description: string }>;
}

test('independent API documentation owners retain naming, public auth and SDK paths', () => {
	const input = {
		APP_NAME: 'One',
		APP_URL: 'https://one.test/',
	};

	const first = resolveOpenApiConfig(input);

	input.APP_NAME = 'Two';
	input.APP_URL = 'https://two.test';
	const second = resolveOpenApiConfig(input);

	const routes = [{ method: 'POST', path: '/one/auth/login' }];

	const a = generateOpenApiSpec(routes, first);

	const b = generateOpenApiSpec(routes, second);

	expect(Object.isFrozen(first)).toBe(true);
	expect(a.info.title).toBe('One API');
	expect(a.servers[0]?.url).toBe('/');
	expect(operation(a, '/one/auth/login', 'post')?.security).toBeUndefined();
	expect(operation(b, '/one/auth/login', 'post')?.security).toBeUndefined();
	expect(renderTypeScriptSdk(a)).toContain('path: "/one/auth/login"');
	expect(renderTypeScriptSdk(b)).toContain('login(');
	expect(generateOpenApiSpec([]).info.title).toBe('Strata API');
});

function operation(
	spec: ReturnType<typeof generateOpenApiSpec>,
	path: string,
	method: string,
): OpenApiOperation | undefined {
	return spec.paths[path]?.[method] as OpenApiOperation | undefined;
}

describe('generateOpenApiSpec', () => {
	test('expands native methods and keeps statically declared response statuses', () => {
		const spec = generateOpenApiSpec([
			{ method: '*', path: '/status' },
			{ method: 'OPTIONS', path: '/status', responseStatus: 204 },
		]);

		expect(Object.keys(spec.paths['/status'] ?? {})).toEqual([
			'get',
			'head',
			'post',
			'put',
			'delete',
			'patch',
			'options',
			'trace',
		]);
		expect(operation(spec, '/status', 'options')?.responses).toEqual({
			204: { description: 'Declared response' },
		});
	});

	test('documents CSRF session alternatives with their environment-specific cookies', () => {
		const spec = generateOpenApiSpec([
			{
				method: 'POST',
				path: '/settings',
				record: record({
					csrf: true,
					auth: 'required',
					credentials: {
						bearer: false,
						sessionCookies: ['session', '__Host-session'],
						csrfCookies: ['csrf', '__Host-csrf'],
					},
				}),
			},
		]);

		expect(operation(spec, '/settings', 'post')?.security).toEqual([
			{ sessionCookieDevelopment: [], csrfCookieDevelopment: [], csrfHeader: [] },
			{ sessionCookieProduction: [], csrfCookieProduction: [], csrfHeader: [] },
		]);
		expect(spec.components.securitySchemes.csrfCookieProduction).toMatchObject({
			in: 'cookie',
			name: '__Host-csrf',
		});
	});

	test('a colon inside a segment is literal, as Bun routes it', () => {
		const spec = generateOpenApiSpec([{ method: 'POST', path: '/api/v1/files:batchGet/:id' }]);

		expect(Object.keys(spec.paths)).toEqual(['/api/v1/files:batchGet/{id}']);
	});

	test('maps registered routes into an OpenAPI document', () => {
		const previousName = process.env.APP_NAME;

		delete process.env.APP_NAME;

		try {
			const spec = generateOpenApiSpec([
				{ method: 'GET', path: '/api/v1/audit-logs' },
				{ method: 'DELETE', path: '/api/v1/projects/:id' },
			]);

			expect(spec.info.title).toBe('Strata API');
			expect(spec.paths['/api/v1/audit-logs']?.get).toBeDefined();
			expect(spec.paths['/api/v1/projects/{id}']?.delete).toBeDefined();
			expect(spec.components.securitySchemes).toEqual({});
		} finally {
			restoreEnvVar('APP_NAME', previousName);
		}
	});

	test('uses the operation policy independently of route names and HTTP verbs', () => {
		const spec = generateOpenApiSpec([
			{ method: 'POST', path: '/auth/login', record: record({ auth: 'required' }) },
			{ method: 'POST', path: '/auth/me', record: record({ auth: 'guest', throttle: 'register' }) },
			{ method: 'GET', path: '/private', record: record({ audience: 'identity' }) },
		]);

		const protectedLogin = operation(spec, '/auth/login', 'post');

		const publicProfile = operation(spec, '/auth/me', 'post');

		expect(protectedLogin?.summary).toBeUndefined();
		expect(protectedLogin?.security).toEqual([{ bearerAuth: [] }]);
		expect(protectedLogin?.responses).toHaveProperty('401');
		expect(publicProfile?.security).toBeUndefined();
		expect(publicProfile?.responses).toHaveProperty('429');
		expect(publicProfile?.responses).not.toHaveProperty('401');
		expect(operation(spec, '/private', 'get')?.security).toBeUndefined();
	});

	test('expresses enforced credentials, permissions, and throttles as operation contracts', () => {
		const spec = generateOpenApiSpec([
			{
				method: 'POST',
				path: '/critical',
				record: record({ csrf: true, signed: [], passwordConfirm: true, ability: 'notes.write' }),
			},
			{ method: 'GET', path: '/directory', record: record({ audience: 'scim' }) },
			{ method: 'POST', path: '/registration', record: record({ throttle: 'register' }) },
			{
				method: 'POST',
				path: '/signed-webhook',
				record: record({ policy: { resource: 'webhook', action: 'receive' } }),
			},
			{ method: 'POST', path: '/csrf-exempt' },
		]);

		const critical = operation(spec, '/critical', 'post');

		const directory = operation(spec, '/directory', 'get');

		expect(critical?.security).toEqual([{ bearerAuth: [], signedUrlAuth: [] }]);
		const content: Record<string, { schema: { $ref: string } }> = {
			'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } },
		};

		expect<unknown>(critical?.responses).toEqual({
			'401': { description: 'Unauthorized', content },
			'403': { description: 'Forbidden', content },
			'423': { description: 'Password confirmation required', content },
			default: { description: 'Response from the handler' },
		});
		expect(critical).toHaveProperty('x-strata-middleware', [
			'csrf',
			'signed',
			'password-confirm',
			'ability:notes.write',
		]);
		expect(directory?.security).toEqual([{ scimBearerAuth: [] }]);
		expect(directory?.responses).toHaveProperty('401');
		expect(operation(spec, '/registration', 'post')?.responses).toHaveProperty('429');
		expect(operation(spec, '/signed-webhook', 'post')?.security).toBeUndefined();
		expect(operation(spec, '/signed-webhook', 'post')?.responses).toHaveProperty('403');
		expect(operation(spec, '/csrf-exempt', 'post')?.responses).not.toHaveProperty('403');
	});

	test('records identity-only tokens, required abilities and optional credential revocation', () => {
		const spec = generateOpenApiSpec([
			{
				method: 'GET',
				path: '/identity',
				record: record({ auth: 'required', tokens: 'identity' }),
			},
			{ method: 'POST', path: '/logout', record: record({ tokens: 'identity' }) },
			{
				method: 'POST',
				path: '/widgets',
				record: record({ auth: 'required', ability: 'widget:create' }),
			},
			{ method: 'GET', path: '/private', record: record({ auth: 'required', tokens: 'refuse' }) },
		]);

		expect(operation(spec, '/identity', 'get')).toMatchObject({
			security: [{ bearerAuth: [] }],
			'x-strata-token-access': 'identity',
		});
		expect(operation(spec, '/logout', 'post')).toMatchObject({
			security: [{ bearerAuth: [] }, {}],
		});
		expect(operation(spec, '/widgets', 'post')).toMatchObject({
			'x-strata-token-access': { abilities: ['widget:create'] },
		});
		expect(operation(spec, '/private', 'get')).toMatchObject({
			'x-strata-token-access': 'denied',
		});
	});

	test('preserves declared contracts and distinguishes JSON syntax from validation', () => {
		const spec = generateOpenApiSpec([
			{
				method: 'POST',
				path: '/orders',
				record: record({ auth: 'required' }),
				openApi: {
					summary: 'Submit an order',
					requestBody: {
						content: { 'application/order+json': { schema: { type: 'object' } } },
					},
					responses: {
						'201': { description: 'Accepted' },
						'400': { description: 'Malformed JSON request' },
						'422': { description: 'Invalid order' },
					},
					security: [{ bearerAuth: [] }, {}],
				},
			},
			{
				method: 'GET',
				path: '/orders',
				openApi: {
					parameters: [{ name: 'page', in: 'query', schema: { type: 'integer' } }],
					security: [],
				},
			},
			{
				method: 'GET',
				path: '/private',
				record: record({ auth: 'required' }),
				openApi: { security: [] },
			},
		]);

		expect(operation(spec, '/orders', 'post')).toMatchObject({
			summary: 'Submit an order',
			responses: {
				'201': { description: 'Accepted' },
				'400': { description: 'Malformed JSON request' },
				'401': { description: 'Unauthorized' },
				'422': { description: 'Invalid order' },
			},
			security: [{ bearerAuth: [] }],
		});
		expect(operation(spec, '/orders', 'post')?.responses).not.toHaveProperty('204');
		expect(operation(spec, '/orders', 'get')?.security).toEqual([]);
		expect(operation(spec, '/orders', 'get')?.responses).not.toHaveProperty('422');
		expect(operation(spec, '/orders', 'get')?.responses).not.toHaveProperty('400');
		expect(operation(spec, '/private', 'get')?.security).toEqual([{ bearerAuth: [] }]);
	});

	test('does not invent webhook or billing paths that were not registered', () => {
		const spec = generateOpenApiSpec([
			{ method: 'GET', path: '/health' },
			{ method: 'POST', path: '/api/v1/auth/login' },
		]);

		const serialized = JSON.stringify(spec);

		expect(spec.paths['/health']).toBeDefined();
		expect(serialized).not.toContain('/webhooks');
		expect(serialized).not.toContain('/billing');
	});

	test('the SDK accepts the credentials and parameters of an issued signed link', () => {
		const spec = generateOpenApiSpec([
			{ method: 'POST', path: '/api/v1/action/:id', record: record({ signed: [] }) },
		]);

		const sdk = renderTypeScriptSdk(spec);

		expect(sdk).toContain('query: { "expires": number; "signature": string }');
		expect(sdk).toContain('["signature", "scalar", true]');
		expect(sdk).toContain(`\`/api/v1/action/\${$segment(id)}\``);
	});
});
