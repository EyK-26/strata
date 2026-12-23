import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ValidationError } from '@getstrata/core/errors/http';
import {
	createCsrfMiddleware,
	csrfMiddlewareOptionsFromEnvironment,
} from '@getstrata/core/http/csrfMiddleware';
import { defineJsonResource, paginatedResourceSchema } from '@getstrata/core/http/resources';
import { errorResponse } from '@getstrata/core/http/response';
import { renderTypeScriptSdk } from '@getstrata/core/openapi/generator';
import type { OpenApiSchema } from '@getstrata/core/openapi/registeredRoute';

const directory = await mkdtemp(join(tmpdir(), 'strata-sdk-contract-'));

afterAll(async () => {
	await rm(directory, { recursive: true, force: true });
});

let generation = 0;

async function load(sdk: string) {
	const path = join(directory, `client${generation++}.ts`);

	await Bun.write(path, sdk);

	return import(path);
}

/** `tsc --strict` over the files, returning its diagnostics. */
async function compile(files: Record<string, string>): Promise<string> {
	const folder = join(directory, `typed${generation++}`);

	for (const [name, text] of Object.entries(files)) {
		await Bun.write(join(folder, name), text);
	}

	const result = Bun.spawnSync(
		[
			join(import.meta.dir, '../../node_modules/.bin/tsc'),
			'--ignoreConfig',
			'--noEmit',
			'--strict',
			'--noUncheckedIndexedAccess',
			'--exactOptionalPropertyTypes',
			'--noUnusedLocals',
			'--noUnusedParameters',
			'--target',
			'ES2022',
			'--module',
			'Preserve',
			'--lib',
			'ES2022,DOM,DOM.Iterable',
			'--types',
			'',
			...Object.keys(files),
		],
		{ cwd: folder },
	);

	return result.stdout.toString() + result.stderr.toString();
}

// biome-ignore lint/suspicious/noExplicitAny: hand-written documents include shapes the types omit.
type Loose = any;

function document(paths: Loose, components: Loose = {}): Loose {
	const { schemas = {}, ...other } = components;

	return {
		openapi: '3.1.0',
		info: { title: 't', version: '1' },
		components: { schemas, securitySchemes: {}, ...other },
		paths,
	};
}

const json = (schema: unknown) => ({
	description: 'ok',
	content: { 'application/json': { schema } },
});

const object = (properties: Record<string, unknown>) => ({
	type: 'object',
	properties,
	required: Object.keys(properties),
});

const record = object({ id: { type: 'integer' } });

const get = (responses: Loose = { '200': json(record) }, extra: Loose = {}) => ({
	get: { responses, ...extra },
});

const render = (paths: Loose, components?: Loose, prefix = '/api/v1') =>
	renderTypeScriptSdk(document(paths, components), prefix);

/** A stub server recording what the client sent. */
function server(respond: (url: string, init: RequestInit, count: number) => Response) {
	const sent: Array<{ url: string; init: RequestInit; headers: Headers }> = [];

	return {
		sent,
		fetch(url: string, init: RequestInit) {
			sent.push({ url, init, headers: new Headers(init.headers) });

			return Promise.resolve(respond(url, init, sent.length));
		},
	};
}

describe('generated names', () => {
	const nasty = [
		'calls',
		'payloads',
		'kinds',
		'requests',
		'query-styles',
		'successes',
		'success',
		'success-statuses',
		'error-statuses',
		'failures',
		'failure',
		'field-errors',
		'validation-failures',
		'other-failures',
		'unexpected-response-errors',
		'call-options',
		'client-options',
		'clients',
		'client',
		'create-clients',
		'records',
		'record',
		'promises',
		'promise',
		'responses',
		'headers',
		'errors',
		'dates',
		'arrays',
		'objects',
		'blobs',
		'form-datas',
		'readonlys',
		'excludes',
		'extracts',
		'partials',
		'strings',
		'maps',
		'2fa',
		'delete',
		'constructor',
		'string',
		'any',
		'type',
	];

	const paths = Object.fromEntries(
		nasty.flatMap((name) => {
			const body = object({ [`${name}Name`]: { type: 'string' } });

			return [
				[
					`/api/v1/${name}`,
					{
						get: {
							responses: {
								'200': json(
									paginatedResourceSchema(object({ [name]: { type: 'string' } }) as never),
								),
							},
						},
						post: {
							requestBody: { content: { 'application/json': { schema: body } } },
							responses: { '201': json(object({ id: { type: 'integer' }, made: body })) },
						},
					},
				],
				[`/api/v1/${name}/{id}`, get({ '200': json(object({ [name]: { type: 'integer' } })) })],
			];
		}),
	);

	const components = Object.fromEntries(
		['Success', 'Call', '$Call', '2fa', 'Record', 'createClient'].map((name) => [name, record]),
	);

	test('compile under tsc --strict whatever the resources and components are called', async () => {
		const sdk = render(paths, { schemas: components });

		expect(await compile({ 'client.ts': sdk })).toBe('');
		expect(sdk).toContain('export type Call = ');
		expect(sdk).toContain('export type Type2fa = ');
		expect(sdk).toContain('export type RequestType = ');
	}, 60_000);

	test('keep the configured prefix apart from other version segments', async () => {
		const module = await load(
			render({
				'/api/v1/projects': get(),
				'/api/v2/projects': get(),
				'/api/v1/engines/v8': get(),
				'/api/v1/projects/{id}': get(undefined, { operationId: 'projects.show' }),
			}),
		);

		const api = module.createClient();

		expect(typeof api.projects.list).toBe('function');
		expect(typeof api.v2.projects).toBe('function');
		expect(typeof api.engines.v8).toBe('function');
		expect(typeof api.projects.show).toBe('function');
		expect(api.projects.projects).toBeUndefined();
	});

	test.each(['/api/v1/_', '/api/v1/日本/things'])('refuse the unnameable path %s', (path) => {
		expect(() => render({ [path]: get() })).toThrow('has no letter or digit');
	});
});

describe('unsupported and referenced OpenAPI', () => {
	test.each(['default', '4XX', '2XX'])('refuses a %s response with a body', (status) => {
		expect(() => render({ '/api/v1/a': get({ [status]: json(record) }) })).toThrow(
			`GET /api/v1/a: a "${status}" response with a body is not supported`,
		);
	});

	test('accepts a default response without a body', () => {
		expect(render({ '/api/v1/a': get({ default: { description: 'x' } }) })).not.toContain(
			'expect:',
		);
	});

	test('resolves referenced parameters, responses, bodies and path-item parameters', async () => {
		const sdk = render(
			{
				'/api/v1/tags': {
					parameters: [{ $ref: '#/components/parameters/Page' }],
					get: {
						parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }],
						responses: { '200': { $ref: '#/components/responses/Tags' } },
					},
					post: {
						requestBody: { $ref: '#/components/requestBodies/Tag' },
						responses: { '201': json({ $ref: '#/components/schemas/Alias' }) },
					},
				},
			},
			{
				schemas: {
					Tag: record,
					Alias: { $ref: '#/components/schemas/Tag' },
					Page: object({
						data: { $ref: '#/components/schemas/List' },
						meta: object({ total: { type: 'integer' } }),
					}),
					List: { type: 'array', items: { $ref: '#/components/schemas/Tag' } },
				},
				parameters: { Page: { name: 'page', in: 'query', schema: { type: 'integer' } } },
				responses: { Tags: json({ $ref: '#/components/schemas/Page' }) },
				requestBodies: { Tag: json(record) },
			},
		);

		expect(sdk).toContain('"page"?: number; "q"?: string');
		expect(sdk).toContain('async list(');
		expect(sdk).toContain('async create(body?: ');
		expect(sdk).toContain('expect: { 200: "page" }');
		expect(sdk).toContain('Success<200, List> & { meta: ');
		expect(await compile({ 'client.ts': sdk })).toBe('');
	});

	test.each<[string, Loose, Loose, string]>([
		[
			'an unknown parameter reference',
			{ '/api/v1/a': get(undefined, { parameters: [{ $ref: '#/components/parameters/No' }] }) },
			{},
			'GET /api/v1/a: cannot resolve $ref "#/components/parameters/No"',
		],
		[
			'an external schema reference',
			{ '/api/v1/a': get({ '200': json({ $ref: 'other.json#/X' }) }) },
			{},
			'GET /api/v1/a: $ref "other.json#/X" is not a schema',
		],
		[
			'a missing schema reference in a component',
			{},
			{ schemas: { A: object({ b: { $ref: '#/components/schemas/No' } }) } },
			'components.schemas (type A): $ref "#/components/schemas/No" is not a schema',
		],
		[
			'a component that is only itself',
			{},
			{ schemas: { Loop: { allOf: [{ $ref: '#/components/schemas/Loop' }] } } },
			'components.schemas.Loop refers to itself',
		],
		['a referenced path item', { '/api/v1/a': { $ref: '#/x' } }, {}, 'path item $ref'],
		[
			'a parameter that is not one',
			{ '/api/v1/a': get(undefined, { parameters: [{ $ref: '#/components/parameters/Bad' }] }) },
			{ parameters: { Bad: {} } },
			'{} is not one of the parameters',
		],
	])('refuses %s', (_, paths, components, message) => {
		expect(() => render(paths, components)).toThrow(message);
	});

	test('types declared properties together with additional ones', async () => {
		const sdk = render(
			{ '/api/v1/a': get() },
			{
				schemas: {
					Anything: { allOf: [true] },
					Mixed: {
						type: 'object',
						properties: { a: { type: 'string' }, b: { type: 'boolean' } },
						required: ['a'],
						additionalProperties: { type: 'integer' },
					},
					Open: {
						type: 'object',
						properties: { a: { type: 'string' } },
						additionalProperties: true,
					},
				},
			},
		);

		const consumer = `import type { Mixed, Open } from './client';
const mixed: Mixed = { a: 'x', b: true, extra: 1 };
const open: Open = { a: 'x', extra: {} };
// @ts-expect-error an extra value has the documented type
const wrong: Mixed = { a: 'x', extra: [] };
export { mixed, open, wrong };
`;

		expect(await compile({ 'client.ts': sdk, 'consumer.ts': consumer })).toBe('');
	});
});

test('literal text in paths and comments cannot escape its template or comment', async () => {
	const sdk = render({
		'/api/v1/a`b${/{id}': get(undefined, {
			summary: '*/ globalThis.sdkInjected = 2; /*',
			operationId: 'calls.template',
		}),
		'/api/v1/c\\d/{id}': get(undefined, { operationId: 'calls.backslash' }),
	});

	const stub = server(() => Response.json({ id: 1 }));

	const api = (await load(sdk)).createClient({ fetch: stub.fetch });

	await api.calls.template('7');
	expect(stub.sent.at(-1)?.url).toBe('/api/v1/a`b${/7');
	// The literal backslash reaches the URL guard, which refuses it.
	await expect(api.calls.backslash('7')).rejects.toThrow('A request path must start with "/"');
	expect((globalThis as Loose).sdkInjected).toBeUndefined();
});

const things = {
	'/api/v1/auth/csrf': get({ '200': json(object({ token: { type: 'string' } })) }),
	'/api/v1/things': {
		get: {
			parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }],
			responses: { '200': json(paginatedResourceSchema(record as never)) },
		},
		post: {
			requestBody: {
				required: true,
				content: { 'application/json': { schema: object({ name: { type: 'string' } }) } },
			},
			responses: {
				'201': json(record),
				'422': json({ type: 'object' }),
			},
		},
	},
	'/api/v1/things/{id}': {
		get: {
			responses: { '200': json(record) },
			parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
		},
		delete: { responses: { '204': { description: 'gone' } } },
	},
};

const thingsClient = await load(render(things));

const client = (stub: ReturnType<typeof server>, options: Loose = {}) =>
	thingsClient.createClient({ fetch: stub.fetch, ...options });

describe('requests stay under the base URL', () => {
	const hostile = ['/\\evil.test/x', '/\t/evil.test/x', '/\n/evil.test', '/\r/evil.test', 'x'];

	test.each(['', 'https://app.example', '/prefix/', 'https://app.example/prefix'])(
		'with base %p',
		async (baseUrl) => {
			const stub = server(() => new Response('ok'));

			const api = client(stub, { baseUrl, token: 'secret' });

			const escaping = baseUrl.includes('prefix')
				? ['/../../x', '/%2e%2e/x', '/a/../../x']
				: baseUrl === ''
					? ['//evil.test/x']
					: [];

			for (const path of [...hostile, ...escaping]) {
				await expect(api.request(path)).rejects.toThrow('A request path must start with "/"');
			}

			expect(stub.sent).toHaveLength(0);

			await api.request('/a/../b?next=/../..');
			// An absolute base gives the URL that was checked, normalised.
			expect(stub.sent[0]?.url).toBe(
				baseUrl.startsWith('https:')
					? `${baseUrl.replace(/\/+$/, '')}/b?next=/../..`
					: `${baseUrl.replace(/\/+$/, '')}/a/../b?next=/../..`,
			);
		},
	);

	test.each(['https://a.test?x=1', 'https://a.test#f', 'https:\\\\a.test'])(
		'refuses the base %p',
		(baseUrl) => {
			expect(() => thingsClient.createClient({ baseUrl })).toThrow('baseUrl must be');
		},
	);

	test.each([
		'ftp://a.test',
		'file:///tmp/api',
		'javascript:alert(1)',
		' data:text/plain,x',
		'https://user:secret@a.test',
		'http://user@a.test/api',
		'//user@a.test',
	])('refuses the base %p', (baseUrl) => {
		expect(() => thingsClient.createClient({ baseUrl })).toThrow(
			'baseUrl must be an http or https URL without a username or password.',
		);
	});

	test.each(['', '/prefix', 'https://other.example/prefix'])(
		'on a page, fetches the URL it checked with base %p',
		async (baseUrl) => {
			const stub = server(() => new Response('ok'));

			// A page's `<base href>` would resolve a relative URL elsewhere.
			Reflect.set(globalThis, 'location', { href: 'https://app.example/app/page' });
			try {
				await client(stub, { baseUrl }).request('/x?q=1');
			} finally {
				Reflect.deleteProperty(globalThis, 'location');
			}

			expect(stub.sent[0]?.url).toBe(
				baseUrl.startsWith('https:')
					? 'https://other.example/prefix/x?q=1'
					: `https://app.example${baseUrl}/x?q=1`,
			);
		},
	);

	test.each(['Authorization', 'authorization', 'AUTHORIZATION'])(
		'refuses a static %s header in a cookie session',
		(name) => {
			const headers = { [name]: 'Bearer t' };

			expect(() => thingsClient.createClient({ csrf: true, headers })).toThrow(
				'A cookie session takes no Authorization header: pass token instead of csrf',
			);
			expect(() => thingsClient.createClient({ headers })).not.toThrow();
		},
	);

	test('refuses a bearer token beside a cookie session', () => {
		for (const token of ['t', () => 't']) {
			expect(() => thingsClient.createClient({ csrf: true, token })).toThrow(
				'Pass token for bearer requests or csrf for a cookie session, not both.',
			);
		}

		expect(() => thingsClient.createClient({ csrf: false, token: 't' })).not.toThrow();
		expect(() => thingsClient.createClient({ csrf: true, token: undefined })).not.toThrow();
	});
});

describe('responses are not typed beyond what was checked', () => {
	test.each<[string, Response, string]>([
		[
			'a page that is HTML',
			new Response('<html>', { headers: { 'Content-Type': 'text/html' } }),
			'a response that is not JSON',
		],
		['an empty body', new Response(null, { status: 200 }), 'a response that is not JSON'],
		[
			'an empty JSON body',
			new Response('', { headers: { 'Content-Type': 'application/json' } }),
			'an empty response',
		],
		['another success status', Response.json({}, { status: 202 }), 'the undocumented status 202'],
		['a list without meta', Response.json({ data: [] }), 'a response that is not a page'],
		[
			'unparsable JSON',
			new Response('<oops', { headers: { 'Content-Type': 'application/json' } }),
			'not valid JSON',
		],
	])('rejects %s', async (_, response, message) => {
		const api = client(server(() => response));

		const error = await api.things.list().catch((thrown: unknown) => thrown);

		expect(error).toBeInstanceOf(thingsClient.UnexpectedResponseError);
		expect(error.message).toContain(message);
		expect(error.response).toBe(response);
	});

	test('reports the documented empty success', async () => {
		// A 204 has no data, whatever headers a proxy adds to it.
		const stub = server(
			() => new Response(null, { status: 204, headers: { 'Content-Type': 'text/plain' } }),
		);

		expect(await client(stub).things.delete('1')).toMatchObject({
			ok: true,
			status: 204,
			data: undefined,
		});
	});

	test.each<[Loose, string]>([
		[{ error: 'No.', detail: 'd' }, 'No.'],
		[{ detail: 'Detail.' }, 'Detail.'],
		[{ error: { nested: true }, message: 'Message.' }, 'Message.'],
		[{ error: '' }, 'HTTP 409'],
		[undefined, 'HTTP 409'],
	])('names the failure %p', async (body, expected) => {
		const api = client(
			server(
				() =>
					new Response(body && JSON.stringify(body), {
						status: 409,
						statusText: 'Ignored',
						headers: { 'Content-Type': 'application/problem+json', 'Retry-After': '1' },
					}),
			),
		);

		const result = await api.things.list();

		expect(result.error).toBe(expected);
		expect(result.headers.get('Retry-After')).toBe('1');
	});

	test('reads the framework validation error as string lists', async () => {
		const refusal = () =>
			errorResponse(
				new ValidationError('The given data was invalid.', {
					name: 'Required',
					tags: ['Too long', 3],
					nested: { no: 1 },
				}),
			);

		const result = await client(server(refusal)).things.create({ name: '' });

		expect(result.status).toBe(422);
		expect(result.error).toBe('The given data was invalid.');
		expect(result.errors).toEqual({ name: ['Required'], tags: ['Too long'] });
	});
});

describe('calls', () => {
	test('reject instead of throwing synchronously', async () => {
		const api = client(server(() => new Response()));

		for (const call of [
			() => api.things.show('..'),
			() => api.things.list({ query: { q: {} } }),
			() => api.things.create(undefined, { headers: null }),
		]) {
			const pending = call();

			expect(pending).toBeInstanceOf(Promise);
			await pending.catch(() => undefined);
		}

		await expect(api.things.show('.')).rejects.toThrow('Invalid path parameter');
	});

	test('refuse redirects, skip undefined query values and pass credentials and fetch unbound', async () => {
		let receiver: unknown = 'unset';

		const stub = server(() => Response.json({ data: [], meta: {} }));

		const api = thingsClient.createClient({
			credentials: 'omit',
			fetch(this: unknown, url: string, init: RequestInit) {
				receiver = this;

				return stub.fetch(url, init);
			},
		});

		await api.things.list({ query: { q: undefined } });
		await api.request('/raw');

		expect(receiver).toBeUndefined();
		expect(stub.sent[0]?.url).toBe('/api/v1/things');
		expect(stub.sent[0]?.init.redirect).toBe('error');
		expect(stub.sent[0]?.init.credentials).toBe('omit');
		expect(stub.sent[1]?.init.redirect).toBeUndefined();
	});
});

describe('CSRF', () => {
	const middleware = createCsrfMiddleware(
		csrfMiddlewareOptionsFromEnvironment({ APP_ENV: 'local', APP_KEY: 'k'.repeat(32) }),
	);

	/** The framework's own refusal of a request that carries a stale token. */
	async function refusal(): Promise<Response> {
		const request = new Request('http://localhost/api/v1/things', {
			method: 'POST',
			headers: {
				Accept: 'application/json',
				Cookie: 'strata_session=s; strata_csrf=stale',
				'x-csrf-token': 'stale',
			},
		});

		try {
			return await middleware(request, async () => new Response('passed'));
		} catch (error) {
			return errorResponse(error, request, false);
		}
	}

	test('refreshes the token on the refusal the framework really sends', async () => {
		const refused = await refusal();

		expect(refused.status).toBe(403);
		expect(await refused.clone().json()).toMatchObject({ code: 'csrf_token_mismatch' });

		let issued = 0;

		const stub = server((url, init) => {
			if (url.endsWith('/csrf')) {
				return Response.json({ token: `token${++issued}` });
			}

			return new Headers(init.headers).get('x-csrf-token') === 'token1'
				? refused.clone()
				: Response.json({ id: 1 }, { status: 201 });
		});

		const result = await client(stub, { csrf: true }).things.create({ name: 'x' });

		expect(result.status).toBe(201);
		expect(issued).toBe(2);
	});

	test('drops a stale token even when a stream cannot be resent', async () => {
		let issued = 0;

		const refused = await refusal();

		const stub = server((url) =>
			url.endsWith('/csrf') ? Response.json({ token: `token${++issued}` }) : refused.clone(),
		);

		const api = client(stub, { csrf: true });

		await api.request('/u', { method: 'POST', body: new ReadableStream() });
		await api.request('/u', { method: 'POST', body: new ReadableStream() });

		expect(issued).toBe(2);
	});

	test('passes the caller signal to the token request and survives another caller aborting it', async () => {
		const controller = new AbortController();

		const signals: Array<AbortSignal | null | undefined> = [];

		let fail: (reason: Error) => void = () => {};

		const api = thingsClient.createClient({
			csrf: true,
			fetch(url: string, init: RequestInit) {
				if (!url.endsWith('/csrf')) {
					return Promise.resolve(new Response('ok'));
				}

				signals.push(init.signal);

				return signals.length === 1
					? new Promise((_, reject) => {
							fail = reject;
						})
					: Promise.resolve(Response.json({ token: 't' }));
			},
		});

		const first = api.request('/a', { method: 'POST', signal: controller.signal });

		const second = api.request('/b', { method: 'POST' });

		await Bun.sleep(0);
		controller.abort();
		fail(new Error('aborted'));

		await expect(first).rejects.toThrow('aborted');
		expect((await second).status).toBe(200);
		expect(signals).toEqual([controller.signal, undefined]);
	});

	test.each<[string, Response]>([
		['HTML', new Response('<html>')],
		['a failure', Response.json({ token: 't' }, { status: 500 })],
		['no token', Response.json({})],
	])('names the token endpoint when it answers with %s', async (_, response) => {
		const api = client(
			server(() => response),
			{ csrf: true },
		);

		const error = await api
			.request('/x', { method: 'POST' })
			.catch((thrown: unknown) => thrown as Error);

		expect(error).toBeInstanceOf(thingsClient.UnexpectedResponseError);
		expect(error.message).toContain('/api/v1/auth/csrf');
	});
});

describe('type shapes', () => {
	const schema = (name: string): OpenApiSchema => object({ [name]: { type: 'string' } }) as never;

	const project = defineJsonResource<never>()({
		id: { schema: { type: 'integer' }, read: () => 1 },
	}).schema;

	const sdk = render({
		'/api/v1/auth/me': get({ '200': json(schema('email')) }),
		'/api/v1/projects/{id}': get({ '200': json(project) }),
		'/api/v1/settings': {
			put: {
				requestBody: { content: { 'application/json': { schema: schema('theme') } } },
				responses: { '200': json(schema('theme')) },
			},
		},
		'/api/v1/avatar': {
			post: { requestBody: { content: { 'multipart/form-data': { schema: record } } } },
		},
		'/api/v1/import': {
			post: {
				requestBody: {
					required: true,
					content: {
						'application/json': { schema: schema('url') },
						'multipart/form-data': { schema: record },
					},
				},
			},
		},
	});

	test('names responses, keeps multipart flat and types failures with headers', async () => {
		expect(sdk).toContain('export type AuthMe = ');
		expect(sdk).toContain('Success<200, AuthMe>');
		expect(sdk).toMatch(/Success<200, Settings\w*>/);
		expect(sdk).not.toMatch(/Success<200, \w+Input>/);

		const consumer = `import { createClient } from './client';
const api = createClient();
export async function use(file: Blob) {
  await api.avatar({ file, name: 'a' });
  await api.avatar(new FormData());
  // @ts-expect-error a number is not a multipart value
  await api.avatar({ size: 1 });
  // @ts-expect-error nor is a nested object
  await api.avatar({ file: { nested: 'x' } });
  await api.import({ url: 'u' });
  await api.import(new FormData());
  await api.import({ file }, { contentType: 'multipart/form-data' });
  // @ts-expect-error a multipart record is flat
  await api.import({ url: 1 }, { contentType: 'multipart/form-data' });
  const me = await api.auth.me();
  if (!me.ok) return me.headers.get('Retry-After');
  return me.etag;
}
`;

		expect(await compile({ 'client.ts': sdk, 'consumer.ts': consumer })).toBe('');
	});

	test('sends a flat record as multipart and refuses anything nested', async () => {
		const stub = server(() => new Response());

		const api = (await load(sdk)).createClient({ fetch: stub.fetch });

		await api.avatar({ name: 'a', skipped: undefined });
		expect(stub.sent[0]?.init.body).toBeInstanceOf(FormData);
		const sentForm = stub.sent[0]?.init.body as FormData;

		expect([...sentForm.keys()]).toEqual(['name']);
		await expect(api.avatar({ deep: { no: 1 } })).rejects.toThrow('multipart field deep');
		await api.import({ url: 'u' });
		expect(stub.sent[1]?.init.body).toBe('{"url":"u"}');
	});
});
