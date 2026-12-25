import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defineJsonResource, paginatedResourceSchema } from '@getstrata/core/http/resources';
import { generateOpenApiSpec, renderTypeScriptSdk } from '@getstrata/core/openapi/generator';
import type {
	OpenApiOperation,
	OpenApiSchema,
	RegisteredRoute,
} from '@getstrata/core/openapi/registeredRoute';
import { validateOpenApiSpec } from '@getstrata/core/openapi/validate';

const directory = await mkdtemp(join(tmpdir(), 'strata-sdk-client-'));

afterAll(async () => {
	await rm(directory, { recursive: true, force: true });
});

let generation = 0;

async function load(sdk: string) {
	const path = join(directory, `client${generation++}.ts`);

	await Bun.write(path, sdk);

	return { path, module: await import(path) };
}

const json = (schema: OpenApiSchema, description = 'ok') => ({
	description,
	content: { 'application/json': { schema } },
});

function route(
	method: string,
	path: string,
	openApi: OpenApiOperation = {},
	extra: Partial<RegisteredRoute> = {},
): RegisteredRoute {
	return { method, path, middleware: [], openApi, ...extra };
}

const project = defineJsonResource<never>()({
	id: { schema: { type: 'integer' }, read: () => 1 },
	name: { schema: { type: 'string' }, read: () => '' },
}).schema;

const task = defineJsonResource<never>()({
	id: { schema: { type: 'integer' }, read: () => 1 },
	title: { schema: { type: 'string' }, read: () => '' },
}).schema;

const body = (schema: OpenApiSchema): OpenApiOperation['requestBody'] => ({
	required: true,
	content: { 'application/json': { schema } },
});

const projectBody = body({
	type: 'object',
	properties: { name: { type: 'string' } },
	required: ['name'],
});

const invalid = {
	'422': json({ $ref: '#/components/schemas/ErrorResponse' }, 'Request validation failed'),
};

const binding = (action: string, etag = false) => ({
	model: { parameter: 'id', action, etag, etagEnabled: true, requireIfMatch: true },
});

const projects = '/api/v1/projects';

const spec = generateOpenApiSpec([
	route('GET', '/api/v1/auth/csrf', {
		responses: {
			'200': json({
				type: 'object',
				properties: { token: { type: 'string' } },
				required: ['token'],
			}),
		},
	}),
	route('POST', '/api/v1/auth/login', {
		requestBody: body({
			type: 'object',
			properties: { email: { type: 'string' }, password: { type: 'string' } },
			required: ['email', 'password'],
		}),
		responses: {
			'200': json({ type: 'object', properties: { ok: { const: true } }, required: ['ok'] }),
			'401': { description: 'Additional authentication required' },
			...invalid,
		},
	}),
	route('GET', projects, {
		parameters: [
			{ name: 'page', in: 'query', schema: { type: 'integer' } },
			{ name: 'per_page', in: 'query', schema: { type: 'integer' } },
		],
		responses: { '200': json(paginatedResourceSchema(project)) },
	}),
	route('POST', projects, {
		requestBody: projectBody,
		parameters: [
			{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } },
		],
		responses: { '201': json(project), ...invalid },
	}),
	route('GET', `${projects}/:id`, { responses: { '200': json(project) } }, binding('view', true)),
	route(
		'PATCH',
		`${projects}/:id`,
		{ requestBody: projectBody, responses: { '200': json(project), ...invalid } },
		binding('update'),
	),
	route(
		'DELETE',
		`${projects}/:id`,
		{ responses: { '204': { description: 'Record deleted' } } },
		binding('delete'),
	),
	route('GET', `${projects}/:project/tasks`, {
		responses: { '200': json(paginatedResourceSchema(task)) },
	}),
	route('POST', `${projects}/:project/archive`),
	route('GET', '/api/v1/reports/export', {
		responses: { '200': { description: 'CSV', content: { 'text/csv': {} } } },
	}),
]);

const sdk = renderTypeScriptSdk(spec, '/api/v1');

function members(value: object, prefix = ''): string[] {
	return Object.entries(value).flatMap(([key, member]) =>
		typeof member === 'function' ? [`${prefix}${key}`] : members(member, `${prefix}${key}.`),
	);
}

async function names(routes: RegisteredRoute[], prefix = '/api/v1') {
	const { module } = await load(renderTypeScriptSdk(generateOpenApiSpec(routes), prefix));

	return members(module.createClient())
		.filter((name) => name !== 'request')
		.sort();
}

describe('SDK operation names', () => {
	test('groups REST collections, members, nested resources and actions', async () => {
		expect(validateOpenApiSpec(spec)).toEqual([]);
		const { module } = await load(sdk);

		expect(members(module.createClient()).sort()).toEqual([
			'auth.csrf',
			'auth.login',
			'projects.archive',
			'projects.create',
			'projects.delete',
			'projects.list',
			'projects.show',
			'projects.tasks.list',
			'projects.update',
			'reports.export',
			'request',
		]);
	});

	test('names singletons, verbs, versions and operation ids', async () => {
		expect(
			await names([
				route('GET', '/api/v1/auth/mfa'),
				route('POST', '/api/v1/auth/mfa', { operationId: 'enroll' }),
				route('POST', '/api/v1/auth/mfa/management'),
				route('PATCH', '/api/v1/auth/password'),
				route('PUT', '/api/v1/settings/:key'),
				route('PATCH', '/api/v1/settings/:key'),
				route('POST', '/api/v1/orders', {
					responses: { '201': json({ type: 'object', properties: { id: { type: 'integer' } } }) },
				}),
				route('GET', '/api/v1/tags', {
					responses: { '200': json({ type: 'array', items: { type: 'string' } }) },
				}),
				route('GET', '/scim/v2/ResourceTypes/:id'),
				route('GET', '/api/user'),
				route('POST', '/api/v1/auth/login', { operationId: 'login' }),
				route('POST', '/api/v1/uploads/:id', { operationId: 'attach-file' }),
				route('GET', '/api/v1'),
				route('GET', '/api/v1/2024'),
			]),
		).toEqual([
			'2024',
			'auth.login',
			'auth.mfa.enroll',
			'auth.mfa.management',
			'auth.mfa.show',
			'auth.password.update',
			'orders.create',
			'scim.v2.resourceTypes.show',
			'settings.replace',
			'settings.update',
			'show',
			'tags.list',
			'uploads.attachFile',
			'user',
		]);
	});

	test.each<[string, RegisteredRoute[], string]>([
		[
			'a repeated operation id',
			[
				route('GET', '/api/v1/a', { operationId: 'read' }),
				route('GET', '/api/v1/a/:id', { operationId: 'read' }),
			],
			'GET /api/v1/a and GET /api/v1/a/{id} are both named api.a.read',
		],
		[
			'an operation where a namespace is',
			[route('POST', '/api/v1/a/b'), route('GET', '/api/v1', { operationId: 'a' })],
			'POST /api/v1/a/b and GET /api/v1 are both named api.a',
		],
		[
			'a namespace where an operation is',
			[route('GET', '/api/v1', { operationId: 'a' }), route('POST', '/api/v1/a/b')],
			'GET /api/v1 and POST /api/v1/a/b are both named api.a',
		],
		[
			'the raw request method',
			[route('GET', '/api/v1/request')],
			'GET /api/v1/request and a reserved client member are both named api.request',
		],
		[
			'a thenable member',
			[route('GET', '/api/v1/jobs/then')],
			'a reserved client member are both named api.jobs.then',
		],
	])('refuses %s', (_, routes, message) => {
		expect(() => renderTypeScriptSdk(generateOpenApiSpec(routes), '/api/v1')).toThrow(message);
	});
});

const consumer = `import { createClient, type Project, type ProjectInput, type Task, type AuthLoginInput, type PaginationMeta } from './client';
const api = createClient({ baseUrl: 'https://app.example', token: () => undefined });
createClient({ csrf: true });
// @ts-expect-error a cookie session takes no bearer token
createClient({ csrf: true, token: 't' });

export async function use() {
  const input: ProjectInput = { name: 'Keyboard' };
  const created = await api.projects.create(input, { headers: { 'Idempotency-Key': 'one' } });
  if (created.ok) {
    const project: Project = created.data;
    const id: number = project.id;
    // @ts-expect-error undocumented property
    created.data.missing;
    return id;
  } else if (created.status === 422) {
    const messages: string[] | undefined = created.errors.name;
    const nested: string[] | undefined = created.errors['items.0.name'];
    return [messages, nested, created.body.error];
  } else {
    // @ts-expect-error only validation failures carry field errors
    created.errors;
    const status: number = created.status;
    const error: string = created.error;
    return [status, error];
  }
}

export async function records() {
  const shown = await api.projects.show(7);
  if (!shown.ok) return;
  const etag: string | undefined = shown.etag;
  // Every success carries the header, documented or not.
  const created = await api.projects.create({ name: 'x' }, { headers: { 'Idempotency-Key': 'k' } });
  if (created.ok) created.etag satisfies string | undefined;
  await api.projects.update(7, { name: 'x' }, { ifMatch: etag });
  const deleted = await api.projects.delete(7, { ifMatch: etag, signal: new AbortController().signal });
  if (deleted.ok) {
    const nothing: undefined = deleted.data;
    const status: 204 = deleted.status;
    return [nothing, status];
  }
  // @ts-expect-error the precondition header must be passed
  await api.projects.delete(7);
  // @ts-expect-error path parameters are typed
  await api.projects.show('7');
}

export async function lists() {
  const page = await api.projects.list({ query: { page: 2, per_page: 20 } });
  if (page.ok) {
    const items: Project[] = page.data;
    const meta: PaginationMeta = page.meta;
    const first: Project | undefined = page.data[0];
    const total: number = page.meta.total;
    return [items, meta, first, total];
  }
  const tasks = await api.projects.tasks.list('1');
  if (tasks.ok) {
    const items: Task[] = tasks.data;
    return items;
  }
  // @ts-expect-error undocumented query parameter
  await api.projects.list({ query: { sort: 'name' } });
  // @ts-expect-error query parameters are typed
  await api.projects.list({ query: { page: 'two' } });
}

export async function actions() {
  const login: AuthLoginInput = { email: 'a@b.test', password: 'secret' };
  const result = await api.auth.login(login);
  if (result.ok) {
    const ok: true = result.data.ok;
    return ok;
  }
  if (result.status === 401) {
    const body: unknown = result.body;
    return body;
  }
  // @ts-expect-error the body is checked
  await api.auth.login({ email: 'a@b.test' });
  // @ts-expect-error the body is required
  await api.projects.update(7, undefined, { ifMatch: undefined });
  // @ts-expect-error a documented header is required
  await api.projects.create({ name: 'x' });
  const report = await api.reports.export();
  if (report.ok) {
    const csv: string = report.data;
    return csv;
  }
  const raw: Response = await api.request('/api/v1/reports/export');
  return raw;
}
`;

test('the generated client type-checks correct use and rejects wrong use', async () => {
	await Bun.write(join(directory, 'typed/client.ts'), sdk);
	await Bun.write(join(directory, 'typed/consumer.ts'), consumer);

	for (const types of ['ES2022,DOM', 'ES2022,DOM,DOM.Iterable']) {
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
				types,
				'--types',
				'',
				'typed/consumer.ts',
			],
			{ cwd: directory },
		);

		expect(result.stdout.toString() + result.stderr.toString()).toBe('');
	}

	expect(sdk).not.toMatch(/\bany\b[\]>;,)]/);
});

test('a document without operations still generates a client without unused locals', async () => {
	await Bun.write(join(directory, 'empty/client.ts'), renderTypeScriptSdk(generateOpenApiSpec([])));

	const result = Bun.spawnSync(
		[
			join(import.meta.dir, '../../node_modules/.bin/tsc'),
			'--ignoreConfig',
			'--noEmit',
			'--strict',
			'--noUnusedLocals',
			'--noUnusedParameters',
			'--target',
			'ES2022',
			'--module',
			'Preserve',
			'--lib',
			'ES2022,DOM',
			'--types',
			'',
			'empty/client.ts',
		],
		{ cwd: directory },
	);

	expect(result.stdout.toString() + result.stderr.toString()).toBe('');
});

interface Outcome {
	ok: boolean;
	status: number;
	data?: unknown;
	etag?: string;
}

type Method = (...args: unknown[]) => Promise<Outcome>;

interface Api {
	request: (path: string, init?: RequestInit) => Promise<Response>;
	auth: { login: Method };
	projects: { list: Method; create: Method; show: Method; update: Method; delete: Method };
	reports: { export: Method };
}

describe('the generated client at run time', () => {
	let createClient: (options?: Record<string, unknown>) => Api;

	beforeAll(async () => {
		createClient = (await load(sdk)).module.createClient;
	});

	type Sent = { url: string; method: string; headers: Headers; body: unknown };

	function server(respond: (request: Sent, count: number) => Response) {
		const sent: Sent[] = [];

		return {
			sent,
			async fetch(url: string, init: RequestInit) {
				const request = {
					url,
					method: init.method ?? 'GET',
					headers: new Headers(init.headers),
					body: init.body,
				};

				sent.push(request);

				return respond(request, sent.length);
			},
		};
	}

	const record = { id: 7, name: 'Keyboard' };

	test('returns typed data, pagination, validation errors and ETags without throwing', async () => {
		const meta = { page: 2, per_page: 20, total: 21, last_page: 2 };

		const stub = server(({ url, method, headers }) => {
			if (method === 'POST') {
				return Response.json(
					{
						error: 'The given data was invalid.',
						code: 'validation_failed',
						details: { name: ['Required'] },
					},
					{ status: 422 },
				);
			}

			if (method === 'DELETE') {
				return headers.get('If-Match') === '"v2"'
					? new Response(null, { status: 204 })
					: new Response('<html>Precondition</html>', {
							status: 412,
							statusText: 'Precondition Failed',
							headers: { 'Content-Type': 'text/html' },
						});
			}

			if (method === 'PATCH') {
				return Response.json(record, { headers: { ETag: '"v2"' } });
			}

			return url.includes('?')
				? Response.json({ data: [record], meta })
				: Response.json(record, { headers: { ETag: '"v1"' } });
		});

		const api = createClient({
			baseUrl: 'https://app.example//',
			token: async () => 'secret',
			fetch: stub.fetch,
			headers: { 'X-App': 'web' },
			credentials: 'include',
		});

		const shown = await api.projects.show(7);

		expect(shown).toMatchObject({ ok: true, status: 200, data: record, etag: '"v1"' });
		expect(stub.sent[0]?.url).toBe('https://app.example/api/v1/projects/7');
		expect(stub.sent[0]?.headers.get('Authorization')).toBe('Bearer secret');
		expect(stub.sent[0]?.headers.get('X-App')).toBe('web');

		const updated = await api.projects.update(7, { name: 'x' }, { ifMatch: shown.etag });

		expect(updated.etag).toBe('"v2"');
		expect(stub.sent[1]?.headers.get('If-Match')).toBe('"v1"');
		expect(stub.sent[1]?.headers.get('Content-Type')).toBe('application/json');
		expect(stub.sent[1]?.body).toBe('{"name":"x"}');

		expect(await api.projects.delete(7, { ifMatch: shown.etag })).toMatchObject({
			ok: false,
			status: 412,
			error: 'HTTP 412',
			// A body that is not the framework's carries no code.
			code: undefined,
			body: '<html>Precondition</html>',
		});
		expect(await api.projects.delete(7, { ifMatch: updated.etag })).toMatchObject({
			ok: true,
			status: 204,
			data: undefined,
		});

		// A read has nothing to protect: an unset tag is no precondition.
		expect(await api.projects.show(7, { ifMatch: undefined })).toMatchObject({ ok: true });

		// A record that was not read has no tag: nothing is sent, rather than an unconditional write.
		const sent = stub.sent.length;

		await expect(api.projects.delete(7, { ifMatch: undefined })).rejects.toThrow(
			'ifMatch is undefined',
		);
		await expect(api.projects.update(7, { name: 'x' }, { ifMatch: undefined })).rejects.toThrow(
			'ifMatch is undefined',
		);
		expect(stub.sent).toHaveLength(sent);

		expect(await api.projects.list({ query: { page: 2, per_page: 20 } })).toMatchObject({
			ok: true,
			data: [record],
			meta,
		});
		expect(stub.sent.at(-1)?.url).toEndWith('/api/v1/projects?page=2&per_page=20');

		const invalidResult = await api.projects.create(
			{ name: '' },
			{ headers: { 'Idempotency-Key': 'one', Authorization: 'Basic abc' } },
		);

		expect(invalidResult).toMatchObject({
			ok: false,
			status: 422,
			error: 'The given data was invalid.',
			code: 'validation_failed',
			errors: { name: ['Required'] },
		});
		expect(stub.sent.at(-1)?.headers.get('Idempotency-Key')).toBe('one');
		expect(stub.sent.at(-1)?.headers.get('Authorization')).toBe('Basic abc');
	});

	test('reads each response as its operation documents it and rejects network and abort errors', async () => {
		const media = await load(
			renderTypeScriptSdk(
				generateOpenApiSpec(
					[
						['csv', 'text/csv'],
						['pdf', 'application/pdf'],
						['events', 'text/event-stream'],
						['any', undefined],
					].map(([name, type]) =>
						route('GET', `/api/v1/${name}`, {
							responses: {
								'200': { description: 'ok', ...(type ? { content: { [type]: {} } } : {}) },
							},
						}),
					),
				),
				'/api/v1',
			),
		);

		const responses = [
			new Response('a,b', { headers: { 'Content-Type': 'application/octet-stream' } }),
			new Response('%PDF', { headers: { 'Content-Type': 'text/plain' } }),
			new Response('data: 1\n\n', { headers: { 'Content-Type': 'text/event-stream' } }),
			new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'application/pdf' } }),
			new Response('', { headers: { 'Content-Type': 'application/json' } }),
			new Response(null, { status: 200 }),
			new Response('<oops', { status: 500, headers: { 'Content-Type': 'application/json' } }),
		];

		const stub = server((_, count) => responses[count - 1] as Response);

		const api = media.module.createClient({ fetch: stub.fetch });

		expect((await api.csv()).data).toBe('a,b');
		expect((await api.pdf()).data).toBeInstanceOf(Blob);
		expect((await api.events()).data).toBeInstanceOf(ReadableStream);
		// Nothing documented: the content type of the response decides.
		expect((await api.any()).data).toBeInstanceOf(Blob);
		expect((await api.any()).data).toBeUndefined();
		expect((await api.any()).data).toBeUndefined();
		expect(await api.any()).toMatchObject({ ok: false, body: '<oops' });
		expect(stub.sent[0]?.headers.has('Authorization')).toBeFalse();

		const offline = createClient({
			fetch: async () => {
				throw new TypeError('offline');
			},
		});

		await expect(offline.reports.export()).rejects.toThrow('offline');

		const real = createClient({ baseUrl: 'http://127.0.0.1:9' });

		await expect(real.reports.export({ signal: AbortSignal.abort() })).rejects.toThrow();
	});

	test('sends raw requests to the API origin only', async () => {
		const stub = server(() => new Response('raw'));

		const api = createClient({
			baseUrl: 'https://app.example',
			token: 't',
			fetch: stub.fetch,
		});

		expect(await (await api.request('/api/v1/reports/export')).text()).toBe('raw');
		expect(stub.sent[0]?.headers.get('Authorization')).toBe('Bearer t');

		for (const path of ['.evil.test', 'https://evil.test']) {
			await expect(api.request(path)).rejects.toThrow('must start with "/"');
		}

		expect(stub.sent).toHaveLength(1);
	});

	test('obtains the CSRF token once and refreshes it once after a CSRF refusal', async () => {
		let current = 'first';

		let issued = 0;

		const stub = server(({ url, method, headers }) => {
			if (url.endsWith('/auth/csrf')) {
				issued++;

				return Response.json({ token: current });
			}

			if (method === 'GET') {
				return Response.json(record);
			}

			if (headers.get('x-csrf-token') !== current) {
				return Response.json({ error: 'Stale.', code: 'csrf_token_mismatch' }, { status: 403 });
			}

			return Response.json({ ok: true });
		});

		const api = createClient({ csrf: true, fetch: stub.fetch });

		const credentials = { email: 'a@b.test', password: 'p' };

		await api.projects.show(1);
		expect(issued).toBe(0);
		await Promise.all([api.auth.login(credentials), api.auth.login(credentials)]);
		expect(issued).toBe(1);

		current = 'second';
		const rotated = await Promise.all([api.auth.login(credentials), api.auth.login(credentials)]);

		expect(rotated.map(({ status }: { status: number }) => status)).toEqual([200, 200]);
		expect(issued).toBe(2);

		const before = stub.sent.length;

		await api.request('/upload', {
			method: 'POST',
			headers: { 'x-csrf-token': 'mine' },
		});
		expect(stub.sent.length).toBe(before + 1);

		current = 'third';
		const streamed = await api.request('/upload', {
			method: 'POST',
			body: new ReadableStream({ start: (controller) => controller.close() }),
		});

		expect(streamed.status).toBe(403);
	});

	test('retries only CSRF refusals, only once, and recovers from a failed token request', async () => {
		const tokens: Array<() => Response> = [
			() => {
				throw new TypeError('offline');
			},
			() => new Response('', { status: 503 }),
			() => Response.json({ token: 'a' }),
			() => Response.json({ token: 'b' }),
		];

		let refusal: Record<string, string> = { error: 'Refused.', code: 'csrf_token_mismatch' };

		const stub = server(({ url }) =>
			url.endsWith('/auth/csrf')
				? (tokens.shift()?.() ?? Response.json({ token: 'z' }))
				: Response.json(refusal, { status: 403 }),
		);

		const api = createClient({ csrf: true, fetch: stub.fetch });

		await expect(api.request('/x', { method: 'POST' })).rejects.toThrow('offline');
		// A failed token request is not cached: the next call asks again.
		await expect(api.request('/x', { method: 'POST' })).rejects.toThrow(
			'The CSRF token endpoint /api/v1/auth/csrf returned 503 without a JSON token.',
		);
		expect((await api.request('/x', { method: 'POST' })).status).toBe(403);
		expect(
			stub.sent.filter(({ url }) => url === '/x').map((s) => s.headers.get('x-csrf-token')),
		).toEqual(['a', 'b']);

		// The text of the refusal decides nothing.
		refusal = { error: 'Invalid or missing CSRF token.' };
		const count = stub.sent.length;

		expect((await api.request('/x', { method: 'DELETE' })).status).toBe(403);
		expect(stub.sent.length).toBe(count + 1);
	});

	test('sends no CSRF token unless asked, and offers no option without a CSRF endpoint', async () => {
		const stub = server(() => Response.json({ ok: true }));

		const api = createClient({ fetch: stub.fetch });

		await api.auth.login({ email: 'a', password: 'b' });
		expect(stub.sent).toHaveLength(1);

		const plain = renderTypeScriptSdk(generateOpenApiSpec([route('GET', '/api/v1/ping')]));

		expect(plain).not.toContain('csrf?: boolean');
		expect(plain).not.toContain('withCsrf');
	});
});

test('components and recursive references become exported types', () => {
	const document = generateOpenApiSpec([
		route('GET', '/api/v1/nodes/:id', {
			responses: { '200': json({ $ref: '#/components/schemas/tree-node' }) },
		}),
	]);

	document.components.schemas = {
		'tree-node': {
			type: 'object',
			properties: { next: { $ref: '#/components/schemas/tree-node' } },
		},
		Response: { type: 'object', properties: { id: { type: 'integer' } } },
		'7': { type: 'string' },
	};

	const rendered = renderTypeScriptSdk(document);

	expect(rendered).toContain('export type TreeNode = { "next"?: TreeNode };');
	expect(rendered).toContain('export type Response2 = ');
	expect(rendered).toContain('export type Schema7 = string;');
	expect(rendered).toContain('Success<200, TreeNode>');
});

test('resource names fall back to their parents before a type is left inline', () => {
	const document = generateOpenApiSpec([
		route('GET', '/api/v1/statuses/:id', { responses: { '200': json(project) } }),
		route('GET', '/api/v1/projects/:project/statuses/:id', {
			responses: { '200': json(task) },
		}),
		route('GET', '/api/v1/categories/:id', {
			responses: { '200': json({ type: 'string' }) },
		}),
		route('GET', '/api/v1/boxes/:id', { responses: { '200': json(project) } }),
	]);

	const rendered = renderTypeScriptSdk(document);

	expect(rendered).toContain('export type Status = ');
	expect(rendered).toContain('export type ProjectStatus = ');
	expect(rendered).toContain('export type Box = Status;');
	expect(rendered).not.toContain('export type Category');
});

test('media variants, repeated parameter names and browser headers render usable signatures', () => {
	const document = generateOpenApiSpec([
		route('POST', '/api/v1/files/:id/parts/:id', {
			parameters: [
				{ name: 'Origin', in: 'header', required: true, schema: { type: 'string' } },
				{ name: 'key', in: 'query', required: true, schema: { type: 'string' } },
			],
			requestBody: {
				content: {
					'multipart/form-data': { schema: { type: 'object' } },
					'application/octet-stream': {},
				},
			},
			responses: {
				'200': { description: 'Events', content: { 'text/event-stream': {} } },
			},
		}),
	]);

	const rendered = renderTypeScriptSdk(document);

	expect(rendered).toContain('async create(id: string, id2: string, ...[body, options]: [');
	expect(rendered).toContain(
		'options?.contentType === "application/octet-stream" ? $raw(body, "application/octet-stream") : $multipart(body)',
	);
	expect(rendered).toContain(`\`/api/v1/files/\${$segment(id)}/parts/\${$segment(id2)}\``);
	expect(rendered).toContain('CallOptions<{ "Origin"?: string;');
	expect(rendered).toContain('Success<200, globalThis.ReadableStream<Uint8Array> | null>');
});

test('create, update and replace share one input type when their bodies are identical', () => {
	const document = generateOpenApiSpec([
		route('PUT', `${projects}/:id`, { requestBody: projectBody }),
		route('PATCH', `${projects}/:id`, { requestBody: projectBody }),
		route('POST', projects, { requestBody: projectBody }),
	]);

	const rendered = renderTypeScriptSdk(document);

	expect(rendered).toContain('update(id: string, body: ProjectInput');
	expect(rendered).toContain('replace(id: string, body: ProjectInput');
	expect(rendered).toContain('create(body: ProjectInput');
	expect(rendered).not.toContain('ProjectUpdateInput');
});
