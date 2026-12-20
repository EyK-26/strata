import { describe, expect, test } from 'bun:test';

import {
	generateOpenApiSpec,
	renderTypeScriptSdk,
	resolveOpenApiConfig,
} from '@getstrata/core/openapi/generator';

import { restoreEnvVar } from '../helpers/restoreEnv';

interface OpenApiOperation {
	summary?: string;
	security?: Array<Record<string, unknown[]>>;
	responses?: Record<string, { description: string }>;
}

test('independent API documentation owners retain naming, public auth and SDK paths', () => {
	const input = {
		APP_NAME: 'One',
		APP_URL: 'https://one.test/',
		API_PREFIX: 'one',
		APP_SDK_CLASS: 'OneSdk',
	};

	const first = resolveOpenApiConfig(input);

	input.APP_NAME = 'Two';
	input.APP_URL = 'https://two.test';
	input.API_PREFIX = '/two/';
	input.APP_SDK_CLASS = 'invalid class';
	const second = resolveOpenApiConfig(input);

	const routes = [{ method: 'POST', path: '/one/auth/login', middleware: [] }];

	const a = generateOpenApiSpec(routes, first);

	const b = generateOpenApiSpec(routes, second);

	expect(Object.isFrozen(first)).toBe(true);
	expect(a.info.title).toBe('One API');
	expect(a.servers[0]?.url).toBe('/');
	expect(operation(a, '/one/auth/login', 'post')?.security).toBeUndefined();
	expect(operation(b, '/one/auth/login', 'post')?.security).toBeUndefined();
	expect(renderTypeScriptSdk(a, first.apiPrefix, first.sdkClassName)).toContain(
		'export class OneSdk',
	);
	expect(renderTypeScriptSdk(b, second.apiPrefix, second.sdkClassName)).toContain(
		'export class TwoClient',
	);
	expect(resolveOpenApiConfig({ APP_NAME: '!!', API_PREFIX: '/' }).sdkClassName).toBe('AppClient');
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
			{ method: '*', path: '/status', middleware: [] },
			{ method: 'OPTIONS', path: '/status', middleware: [], responseStatus: 204 },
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
				middleware: ['authenticated', 'csrf'],
				credentials: {
					bearer: false,
					sessionCookies: ['session', '__Host-session'],
					csrfCookies: ['csrf', '__Host-csrf'],
				},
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
		const spec = generateOpenApiSpec([
			{ method: 'POST', path: '/api/v1/files:batchGet/:id', middleware: ['global', 'api'] },
		]);

		expect(Object.keys(spec.paths)).toEqual(['/api/v1/files:batchGet/{id}']);
	});

	test('maps registered routes into an OpenAPI document', () => {
		const previousName = process.env.APP_NAME;

		delete process.env.APP_NAME;

		try {
			const spec = generateOpenApiSpec([
				{ method: 'GET', path: '/api/v1/audit-logs', middleware: ['global', 'api'] },
				{ method: 'DELETE', path: '/api/v1/projects/:id', middleware: ['global', 'api'] },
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
			{ method: 'POST', path: '/auth/login', middleware: ['global', 'api', 'authenticated'] },
			{ method: 'POST', path: '/auth/me', middleware: ['global', 'api', 'guest', 'login'] },
			{ method: 'GET', path: '/private', middleware: ['global', 'api', 'identity'] },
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
				middleware: ['global', 'api', 'signed', 'password-confirm', 'ability:notes.write', 'csrf'],
			},
			{ method: 'GET', path: '/directory', middleware: ['global', 'api', 'scim'] },
			{ method: 'POST', path: '/registration', middleware: ['api', 'register'] },
			{
				method: 'POST',
				path: '/signed-webhook',
				middleware: ['api', 'policy:webhook.receive', 'csrf', 'csrf-exempt'],
			},
			{ method: 'POST', path: '/csrf-exempt', middleware: ['api', 'csrf', 'csrf-exempt'] },
		]);

		const critical = operation(spec, '/critical', 'post');

		const directory = operation(spec, '/directory', 'get');

		expect(critical?.security).toEqual([{ bearerAuth: [], signedUrlAuth: [] }]);
		expect(critical?.responses).toEqual({
			'401': { description: 'Unauthorized' },
			'403': { description: 'Forbidden' },
			'423': { description: 'Password confirmation required' },
			default: { description: 'Response from the handler' },
		});
		expect(critical).toHaveProperty('x-strata-middleware', [
			'signed',
			'password-confirm',
			'ability:notes.write',
			'csrf',
		]);
		expect(directory?.security).toEqual([{ scimBearerAuth: [] }]);
		expect(directory?.responses).toHaveProperty('401');
		expect(operation(spec, '/registration', 'post')?.responses).toHaveProperty('429');
		expect(operation(spec, '/signed-webhook', 'post')?.security).toBeUndefined();
		expect(operation(spec, '/signed-webhook', 'post')?.responses).toHaveProperty('403');
		expect(operation(spec, '/csrf-exempt', 'post')?.responses).not.toHaveProperty('403');
		expect(renderTypeScriptSdk(spec)).toContain('"scimBearerAuth":[]');
	});

	test('records identity-only tokens, required abilities and optional credential revocation', () => {
		const spec = generateOpenApiSpec([
			{ method: 'GET', path: '/identity', middleware: ['api', 'authenticated', 'token:identity'] },
			{ method: 'POST', path: '/logout', middleware: ['api', 'token:identity'] },
			{
				method: 'POST',
				path: '/widgets',
				middleware: ['api', 'authenticated', 'ability:widget:create'],
			},
			{ method: 'GET', path: '/private', middleware: ['api', 'authenticated', 'token:denied'] },
		]);

		expect(operation(spec, '/identity', 'get')).toMatchObject({
			security: [{ bearerAuth: [] }],
			'x-strata-token-access': 'identity',
		});
		expect(operation(spec, '/logout', 'post')).toMatchObject({
			security: [{ bearerAuth: [] }, {}],
		});
		expect(operation(spec, '/widgets', 'post')).toMatchObject({
			'x-strata-token-access': { ability: 'widget:create' },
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
				middleware: ['authenticated'],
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
				middleware: [],
				openApi: {
					parameters: [{ name: 'page', in: 'query', schema: { type: 'integer' } }],
					security: [],
				},
			},
			{
				method: 'GET',
				path: '/private',
				middleware: ['authenticated'],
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

	test('renders valid TypeScript SDK method names', () => {
		const previousClass = process.env.APP_SDK_CLASS;

		const previousName = process.env.APP_NAME;

		delete process.env.APP_SDK_CLASS;
		delete process.env.APP_NAME;

		try {
			const spec = generateOpenApiSpec([
				{ method: 'GET', path: '/api/v1/audit-logs', middleware: [] },
			]);

			const sdk = renderTypeScriptSdk(spec, '/api/v1');

			expect(sdk).toContain('export class StrataClient {');
			expect(sdk).toContain('async getAuditLogs(');
			expect(sdk).toContain('this.request("/api/v1/audit-logs"');
		} finally {
			restoreEnvVar('APP_SDK_CLASS', previousClass);
			restoreEnvVar('APP_NAME', previousName);
		}
	});

	test('honors APP_NAME and APP_SDK_CLASS for a generated client', () => {
		const previousName = process.env.APP_NAME;

		const previousClass = process.env.APP_SDK_CLASS;

		process.env.APP_NAME = 'Forum';
		process.env.APP_SDK_CLASS = 'ForumClient';

		try {
			const config = resolveOpenApiConfig(process.env);

			const spec = generateOpenApiSpec([], config);

			const sdk = renderTypeScriptSdk(spec, config.apiPrefix, config.sdkClassName);

			expect(spec.info.title).toBe('Forum API');
			expect(spec.servers[0]?.description).toBe('Forum API');
			expect(sdk).toContain('export class ForumClient {');
		} finally {
			restoreEnvVar('APP_NAME', previousName);
			restoreEnvVar('APP_SDK_CLASS', previousClass);
		}
	});

	test('does not invent webhook or billing paths that were not registered', () => {
		const spec = generateOpenApiSpec([
			{ method: 'GET', path: '/health', middleware: ['global'] },
			{ method: 'POST', path: '/api/v1/auth/login', middleware: ['global', 'api'] },
		]);

		const serialized = JSON.stringify(spec);

		expect(spec.paths['/health']).toBeDefined();
		expect(serialized).not.toContain('/webhooks');
		expect(serialized).not.toContain('/billing');
	});

	test('the SDK accepts the credentials and parameters of an issued signed link', () => {
		const spec = generateOpenApiSpec([
			{ method: 'POST', path: '/api/v1/action/:id', middleware: ['signed'] },
		]);

		const sdk = renderTypeScriptSdk(spec, '/api/v1');

		expect(sdk).toContain('operationQuery: { "expires": number; "signature": string }');
		expect(sdk).toContain('query.set("signature"');
		expect(sdk).toContain('let path = "/api/v1/action/{id}"');
	});
});
