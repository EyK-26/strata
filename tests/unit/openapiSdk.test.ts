import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { generateOpenApiSpec, renderTypeScriptSdk } from '@getstrata/core/openapi/generator';
import type {
	OpenApiMediaType,
	OpenApiOperation,
	OpenApiParameter,
} from '@getstrata/core/openapi/registeredRoute';
import { validateOpenApiSpec } from '@getstrata/core/openapi/validate';

const recordBody: OpenApiOperation['requestBody'] = {
	required: true,
	content: {
		'application/json': {
			schema: {
				type: 'object',
				properties: {
					mode: { enum: ['add', 'remove'] },
					entries: {
						type: 'array',
						items: {
							type: 'object',
							required: ['value'],
							properties: { value: { type: ['integer', 'null'] } },
						},
					},
					priority: { type: 'integer', default: 1 },
				},
				required: ['mode', 'entries'],
			},
		},
	},
};

const tags: OpenApiParameter = {
	name: 'tags',
	in: 'query',
	schema: { type: 'array', items: { type: 'string' } },
};

const filters: OpenApiParameter = {
	name: 'filters',
	in: 'query',
	schema: {
		type: 'object',
		properties: {
			color: { type: 'string' },
			minimum: { type: 'integer' },
			active: { type: 'boolean' },
			absent: { type: 'string' },
		},
	},
};

const spec = generateOpenApiSpec([
	{
		path: '/api/v1/records/:init',
		method: 'PATCH',
		middleware: [],
		openApi: {
			operationId: 'update',
			requestBody: recordBody,
			parameters: [
				{ name: 'constructor', in: 'query', schema: { type: 'integer' } },
				{ name: 'body', in: 'query', required: true, schema: { type: 'boolean' } },
				{ name: 'If-Match', in: 'header', required: true, schema: { type: 'string' } },
			],
		},
	},
	{
		path: '/api/v1/optional',
		method: 'POST',
		middleware: [],
		openApi: { requestBody: { content: { 'application/json': { schema: { type: 'boolean' } } } } },
	},
	{
		path: '/protocol',
		method: 'POST',
		middleware: [],
		openApi: {
			requestBody: {
				required: true,
				content: {
					'application/x-www-form-urlencoded': {
						schema: {
							type: 'object',
							properties: {
								field: { type: 'string' },
								'optional &': { type: 'string' },
								absent: { type: 'string' },
								count: { type: 'integer' },
								active: { type: 'boolean' },
								cleared: { type: ['string', 'null'] },
							},
							required: ['field'],
						},
					},
					'multipart/form-data': { schema: { type: 'object' } },
				},
			},
		},
	},
	{
		path: '/raw-form',
		method: 'POST',
		middleware: [],
		openApi: {
			requestBody: {
				required: true,
				content: {
					'application/x-www-form-urlencoded': {
						schema: { type: 'object', properties: { tags: tags.schema } },
						encoding: { tags: { style: 'form', explode: true } },
						'x-strata-raw-body': true,
					},
				},
			},
		},
	},
	{
		path: '/form-dictionary',
		method: 'POST',
		middleware: [],
		openApi: {
			requestBody: {
				content: {
					'application/x-www-form-urlencoded; charset=UTF-8': {
						schema: { $ref: '#/components/schemas/FormFields' },
					},
				},
			},
		},
	},
	{
		path: '/provider',
		method: 'POST',
		middleware: [],
		openApi: {
			requestBody: {
				required: true,
				content: { 'application/json': { schema: { type: 'object' }, 'x-strata-raw-body': true } },
			},
		},
	},
	{
		path: '/api/v1/search',
		method: 'GET',
		middleware: ['signed'],
		openApi: {
			parameters: [
				{ ...tags, required: true },
				filters,
				{
					name: 'columns',
					in: 'query',
					explode: false,
					schema: { type: 'array', items: { type: ['integer', 'string'] } },
				},
				{
					name: 'sort',
					in: 'query',
					style: 'form',
					explode: false,
					schema: {
						additionalProperties: { oneOf: [{ type: 'boolean' }, { type: 'string' }] },
					},
				},
				{
					name: 'selection',
					in: 'query',
					style: 'deepObject',
					explode: true,
					schema: { $ref: '#/components/schemas/Selection~1~0' },
				},
				{
					name: 'extras',
					in: 'query',
					schema: { type: 'object', additionalProperties: { type: 'string' } },
				},
				{ name: 'term', in: 'query', schema: { type: 'string' }, explode: false },
				{ name: 'flag', in: 'query', schema: { type: 'boolean' } },
			],
		},
	},
	{
		path: '/api/v1/optional-search',
		method: 'GET',
		middleware: [],
		openApi: { parameters: [tags, filters] },
	},
	{
		path: '/api/v1/required-search',
		method: 'GET',
		middleware: [],
		openApi: {
			parameters: [
				{ ...tags, name: 'packedTags', required: true, explode: false },
				{ ...filters, name: 'packedFilters', required: true, explode: false },
				{ ...filters, required: true },
				{ ...filters, name: 'selection', style: 'deepObject', required: true, explode: true },
			],
		},
	},
]);

spec.components.schemas = {
	...spec.components.schemas,
	FormFields: { type: 'object', additionalProperties: { type: 'integer' } },
	'Selection/~': {
		type: 'object',
		properties: { mode: { enum: ['all', 'any'] }, count: { type: 'integer', nullable: true } },
		required: ['mode'],
		additionalProperties: false,
	},
};

const consumer = `import { createClient } from './client.ts';
const api = createClient();
export async function inputs() {
  const options = { query: { body: false }, ifMatch: 'tag' };
  await api.records.update('example', { mode: 'add', entries: [{ value: null }] }, options);
  // @ts-expect-error body is required
  await api.records.update('example');
  // @ts-expect-error defaulted priority is still a number
  await api.records.update('example', { mode: 'remove', entries: [], priority: '1' }, options);
  // @ts-expect-error enum and nested array inputs are typed
  await api.records.update('example', { mode: 'another', entries: [{ value: true }] }, options);
  // @ts-expect-error path parameter is a string
  await api.records.update(4, { mode: 'add', entries: [] }, options);
  await api.optional();
  await api.optional(false);
  await api.protocol({ field: 'hello world' });
  await api.protocol({ field: '', 'optional &': '', count: 0, active: false, cleared: null });
  // @ts-expect-error a URL-encoded scalar field cannot be an array
  await api.protocol({ field: ['hello'] });
  // @ts-expect-error URL-encoded requests require their declared form field
  await api.protocol({ count: 0 });
  await api.protocol(new FormData());
  await api.rawForm('tags=red&tags=blue');
  // @ts-expect-error raw form bodies require a BodyInit
  await api.rawForm({ tags: ['red'] });
  await api.formDictionary({ count: 0 });
  // @ts-expect-error form dictionaries retain their declared scalar type
  await api.formDictionary({ count: false });
  await api.provider('{ "unmodified": true }');
  const search = { tags: ['red', 'blue'], expires: 20, signature: 'valid' };
  await api.search({ query: { ...search, filters: { color: 'red' }, columns: ['title', 0], sort: { reversed: false }, selection: { mode: 'all', count: null } } });
  // @ts-expect-error repeated query parameters require an array
  await api.search({ query: { ...search, tags: 'red' } });
  // @ts-expect-error flat object properties retain their declared types
  await api.search({ query: { ...search, filters: { minimum: true } } });
  // @ts-expect-error dictionary values retain their declared types
  await api.search({ query: { ...search, sort: { nested: {} } } });
  // @ts-expect-error deep object references retain their literal types
  await api.search({ query: { ...search, selection: { mode: 'none' } } });
  // @ts-expect-error query authentication is still required
  await api.search({ query: { tags: [], expires: 20 } });
  await api.requiredSearch({ query: { packedTags: [], packedFilters: {}, filters: { color: '' }, selection: { active: false } } });
}
`;

const probe = `import assert from 'node:assert/strict';
import { createClient } from './client.ts';
let requests = 0;
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
  requests++;
  const url = new URL(request.url);
  return Response.json({ path: url.pathname, query: url.search, method: request.method, body: await request.text(), match: request.headers.get('If-Match'), media: request.headers.get('Content-Type') });
} });
try {
  const api = createClient({ baseUrl: server.url.origin + '/' });
  const echo = async (result) => (await result).data;
  const record = { mode: 'add', entries: [{ value: null }] };
  const options = { query: { body: false }, ifMatch: 'tag' };
  assert.deepEqual(await echo(api.records.update('string/key', record, options)), { path: '/api/v1/records/string%2Fkey', query: '?body=false', method: 'PATCH', body: JSON.stringify(record), match: 'tag', media: 'application/json' });
  for (const segment of ['', '.', '..']) {
    await assert.rejects(async () => api.records.update(segment, record, options), /Invalid path parameter/);
  }
  assert.equal((await echo(api.optional())).body, '');
  assert.equal((await echo(api.optional(false))).body, 'false');
  assert.equal((await echo(api.protocol({ field: 'hello world' }))).body, 'field=hello+world');
  const formInput = Object.assign(Object.create({ inherited: 'ignore' }), {
    field: 'x +&=☃',
    'optional &': '',
    absent: undefined,
    count: 0,
    active: false,
    cleared: null,
  });
  const encoded = await echo(api.protocol(formInput));
  assert.equal(encoded.media, 'application/x-www-form-urlencoded');
  assert.equal(encoded.body, 'field=x+%2B%26%3D%E2%98%83&optional+%26=&count=0&active=false&cleared=null');
  const requestsBeforeInvalidBody = requests;
  await assert.rejects(async () => api.protocol('field=x'), /Expected an object for the URL-encoded body/);
  await assert.rejects(async () => api.protocol({ field: { value: 'red' } }), /Expected a scalar value in URL-encoded body field field/);
  await assert.rejects(async () => api.protocol({ field: ['red', 'blue'] }), /Expected a scalar value in URL-encoded body field field/);
  assert.equal(requests, requestsBeforeInvalidBody);
  const rawBody = 'tags=red%20blue&tags=%2B';
  const raw = await echo(api.rawForm(rawBody));
  assert.equal(raw.media, 'application/x-www-form-urlencoded');
  assert.equal(raw.body, rawBody);
  const dictionary = await echo(api.formDictionary({ 'record+': 123 }));
  assert.equal(dictionary.media, 'application/x-www-form-urlencoded; charset=UTF-8');
  assert.equal(dictionary.body, 'record%2B=123');
  const form = new FormData();
  form.set('field', 'test');
  for (const contentType of [undefined, 'multipart/form-data']) {
    assert.match((await echo(api.protocol(form, { contentType }))).media, /^multipart\\/form-data; boundary=/);
  }
  assert.equal((await echo(api.provider('{ "unmodified": true }'))).body, '{ "unmodified": true }');
  const auth = { expires: 20, signature: 'test+signature' };
  const search = {
    ...auth,
    tags: ['red,blue', '', 'x+y &=/☃', 'red,blue'],
    filters: Object.assign(Object.create({ inherited: 'ignore' }), { color: 'red', minimum: 0, active: false, absent: undefined }),
    columns: ['a,b', 'c+d', 0],
    sort: { 'with,key': 'a,b', reversed: false },
    selection: { mode: 'all', count: null },
    term: '',
    flag: false,
  };
  const result = await echo(api.search({ query: search }));
  assert.equal(result.query, '?tags=red%2Cblue&tags=&tags=x%2By+%26%3D%2F%E2%98%83&tags=red%2Cblue&color=red&minimum=0&active=false&columns=a%2Cb,c%2Bd,0&sort=with%2Ckey,a%2Cb,reversed,false&selection%5Bmode%5D=all&selection%5Bcount%5D=null&term=&flag=false&expires=20&signature=test%2Bsignature');
  const parsed = new URLSearchParams(result.query);
  assert.deepEqual(parsed.getAll('tags'), search.tags);
  assert.equal(parsed.get('selection[mode]'), 'all');
  assert.equal(parsed.get('signature'), auth.signature);
  assert.equal((await echo(api.search({ query: { ...auth, tags: [''], columns: [], sort: {} } }))).query, '?tags=&columns=&sort=&expires=20&signature=test%2Bsignature');
  assert.equal((await echo(api.optionalSearch({ query: { tags: [], filters: {} } }))).query, '');
  assert.equal((await echo(api.optionalSearch({ query: { filters: { color: undefined } } }))).query, '');
  assert.equal((await echo(api.optionalSearch())).query, '');
  const required = { packedTags: [], packedFilters: {}, filters: { color: '' }, selection: { active: false } };
  assert.equal((await echo(api.requiredSearch({ query: required }))).query, '?packedTags=&packedFilters=&color=&selection%5Bactive%5D=false');
  const requestsBeforeEmptyQuery = requests;
  const rejects = (call, message) => assert.rejects(async () => call(), message);
  await rejects(() => api.search({ query: { ...auth, tags: [] } }), /Required query parameter tags must produce at least one query entry/);
  await rejects(() => api.requiredSearch({ query: { ...required, filters: {} } }), /Required query parameter filters must produce at least one query entry/);
  await rejects(() => api.requiredSearch({ query: { ...required, filters: { color: undefined } } }), /Required query parameter filters must produce at least one query entry/);
  await rejects(() => api.requiredSearch({ query: { ...required, selection: {} } }), /Required query parameter selection must produce at least one query entry/);
  await rejects(() => api.search({ query: auth }), /Required query parameter: tags/);
  await rejects(() => api.search({ query: { ...search, extras: { signature: 'conflict' } } }), /Query key signature is shared by parameters signature and extras/);
  await rejects(() => api.search({ query: { ...auth, tags: [''], extras: { term: 'conflict' } } }), /Query key term is shared by parameters term and extras/);
  await rejects(() => api.search({ query: { ...search, extras: { color: 'conflict' } } }), /Query key color is shared by parameters filters and extras/);
  await rejects(() => api.search({ query: { ...search, extras: { 'selection[mode]': 'conflict' } } }), { message: 'Query key selection[mode] is shared by parameters selection and extras' });
  await rejects(() => api.optionalSearch({ query: { tags: 'red' } }), /Expected an array in query parameter tags/);
  await rejects(() => api.optionalSearch({ query: { filters: ['red'] } }), /Expected an object in query parameter filters/);
  await rejects(() => api.optionalSearch({ query: { filters: { color: ['red'] } } }), /Expected a scalar value in query parameter filters/);
  assert.equal(requests, requestsBeforeEmptyQuery);
} finally { await server.stop(true); }
`;

/** Type-check a consumer of a generated client the way an application would. */
async function compile(sdk: string, files: Record<string, string>) {
	const workspace = await mkdtemp(join(tmpdir(), 'strata-openapi-sdk-'));

	await Promise.all(
		Object.entries({ ...files, 'client.ts': sdk }).map(([name, text]) =>
			Bun.write(join(workspace, name), text),
		),
	);
	await Bun.write(
		join(workspace, 'tsconfig.json'),
		JSON.stringify({
			compilerOptions: {
				strict: true,
				noEmit: true,
				noUnusedLocals: true,
				noUnusedParameters: true,
				noUncheckedIndexedAccess: true,
				target: 'ES2022',
				module: 'Preserve',
				lib: ['ESNext', 'DOM', 'DOM.Iterable'],
				types: [],
				allowImportingTsExtensions: true,
			},
			files: ['client.ts', ...(files['consumer.ts'] ? ['consumer.ts'] : [])],
		}),
	);

	const compiler = join(import.meta.dir, '../../node_modules/.bin/tsc');

	const result = Bun.spawnSync([compiler, '-p', 'tsconfig.json'], { cwd: workspace });

	expect(result.stderr.toString() + result.stdout.toString()).toBe('');

	return workspace;
}

test('every request encoding compiles and is sent as declared', async () => {
	const sdk = renderTypeScriptSdk(spec, '/api/v1');

	expect(renderTypeScriptSdk(spec, '/api/v1')).toBe(sdk);
	expect(validateOpenApiSpec(spec)).toEqual([]);

	const workspace = await compile(sdk, { 'consumer.ts': consumer, 'probe.ts': probe });

	try {
		const run = Bun.spawnSync([process.execPath, 'probe.ts'], { cwd: workspace });

		expect(run.stderr.toString() + run.stdout.toString()).toBe('');
		expect(run.exitCode).toBe(0);
	} finally {
		await rm(workspace, { recursive: true, force: true });
	}
});

test('JSON body types retain composed fields and resolve local schema references', () => {
	const schema = generateOpenApiSpec([
		{
			path: '/api/v1/items',
			method: 'POST',
			middleware: [],
			openApi: {
				requestBody: {
					required: true,
					content: {
						'application/json': {
							schema: {
								allOf: [
									{ $ref: '#/components/schemas/Node~1~0' },
									{
										properties: {
											amount: { type: 'number', nullable: true },
											labels: { type: 'object', additionalProperties: { type: 'boolean' } },
											mode: { anyOf: [{ const: 'create' }, { const: 'edit' }] },
											reference: { oneOf: [{ type: 'integer' }, { type: 'string' }] },
											impossible: false,
											untouched: true,
										},
									},
								],
							},
						},
					},
				},
			},
		},
	]);

	schema.components.schemas = {
		'Node/~': {
			type: 'object',
			properties: { name: { type: 'string' }, parent: { $ref: '#/components/schemas/Node~1~0' } },
			required: ['name'],
		},
	};

	const sdk = renderTypeScriptSdk(schema);

	expect(sdk).toContain('export type Node = { "name": string; "parent"?: Node };');
	expect(sdk).toContain('(Node) & (');
	expect(sdk).toContain('"amount"?: (number) | null');
	expect(sdk).toContain('"labels"?: { [key: string]: boolean }');
	expect(sdk).toContain('"mode"?: "create" | "edit"');
	expect(sdk).toContain('"reference"?: number | string');
	expect(sdk).toContain('"impossible"?: never');
	expect(sdk).toContain('"untouched"?: unknown');
});

test.each<OpenApiParameter['schema']>([
	true,
	{ type: 'array' },
	{ type: 'array', items: { type: 'array', items: { type: 'string' } } },
	{ type: 'array', items: { type: 'string' }, prefixItems: [{ type: 'object' }] },
	{ type: 'object', properties: { nested: { type: 'object' } } },
	{ type: 'object', additionalProperties: { type: 'array', items: { type: 'number' } } },
	{ type: 'object', properties: { color: { type: 'string' } }, patternProperties: {} },
	{ type: 'object', nullable: true, properties: { color: { type: 'string' } } },
	{ type: ['object', 'string'], properties: { color: { type: 'string' } } },
	{ $ref: '#/components/schemas/missing' },
	{ $ref: '#/components/schemas/recursive' },
	{ $ref: 'external.json#/schema' },
])('rejects unsupported query schema %j during SDK generation', (schema) => {
	const document = generateOpenApiSpec([
		{
			path: '/search',
			method: 'GET',
			middleware: [],
			openApi: { parameters: [{ name: 'filter', in: 'query', schema }] },
		},
	]);

	document.components.schemas = {
		recursive: { $ref: '#/components/schemas/recursive' },
	};

	expect(() => renderTypeScriptSdk(document)).toThrow(
		'GET /search query parameter "filter": expected a scalar schema, an array of scalars, or a flat object with scalar properties.',
	);
});

test.each<[OpenApiParameter, string]>([
	[
		{ ...tags, style: 'spaceDelimited', explode: false },
		'style "spaceDelimited" and explode false',
	],
	[{ ...tags, style: 'pipeDelimited', explode: false }, 'style "pipeDelimited" and explode false'],
	[{ ...tags, style: 'deepObject', explode: true }, 'style "deepObject" and explode true'],
	[{ ...filters, style: 'deepObject' }, 'style "deepObject" and explode false'],
	[{ ...filters, style: 'deepObject', explode: false }, 'style "deepObject" and explode false'],
	[{ ...tags, allowReserved: true }, 'allowReserved omitted or false'],
])('rejects unsupported query serialization %j during SDK generation', (parameter, reason) => {
	const document = generateOpenApiSpec([
		{
			path: '/search',
			method: 'GET',
			middleware: [],
			openApi: { parameters: [parameter] },
		},
	]);

	expect(() => renderTypeScriptSdk(document)).toThrow(
		`GET /search query parameter "${parameter.name}"`,
	);
	expect(() => renderTypeScriptSdk(document)).toThrow(reason);
});

test('rejects a structured declaration using the query authentication parameter name', () => {
	const document = generateOpenApiSpec([
		{
			path: '/search',
			method: 'GET',
			middleware: ['signed'],
			openApi: { parameters: [{ ...tags, name: 'signature' }] },
		},
	]);

	expect(() => renderTypeScriptSdk(document)).toThrow(
		'GET /search query parameter "signature": query authentication requires a scalar parameter.',
	);
});

test.each<[OpenApiMediaType, string]>([
	[{}, 'expected an object with scalar fields'],
	[{ schema: { type: 'string' } }, 'expected an object with scalar fields'],
	[
		{ schema: { type: 'object', properties: { tags: tags.schema } } },
		'expected an object with scalar fields',
	],
	[
		{ schema: { type: 'object', properties: { filter: filters.schema } } },
		'expected an object with scalar fields',
	],
	[
		{ schema: { type: 'object', additionalProperties: true } },
		'expected an object with scalar fields',
	],
	[
		{
			schema: { type: 'object', properties: { field: { type: 'string' } } },
			encoding: { field: { contentType: 'application/json' } },
		},
		'custom field encoding requires x-strata-raw-body',
	],
])('rejects unsupported URL-encoded body %j during SDK generation', (media, reason) => {
	const mediaType = 'application/x-www-form-urlencoded; charset=UTF-8';

	const document = generateOpenApiSpec([
		{
			path: '/submit',
			method: 'POST',
			middleware: [],
			openApi: { requestBody: { content: { [mediaType]: media } } },
		},
	]);

	expect(() => renderTypeScriptSdk(document)).toThrow(`POST /submit ${mediaType} body: ${reason}`);
});
