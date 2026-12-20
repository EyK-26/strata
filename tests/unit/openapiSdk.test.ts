import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { generateOpenApiSpec, renderTypeScriptSdk } from '@getstrata/core/openapi/generator';
import type { OpenApiOperation, RegisteredRoute } from '@getstrata/core/openapi/registeredRoute';
import { validateOpenApiSpec } from '@getstrata/core/openapi/validate';

function route(path: string, operationId?: string): RegisteredRoute {
	return { path, method: 'GET', middleware: [], openApi: { operationId } };
}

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

const spec = generateOpenApiSpec([
	route('/api/v1/url', 'baseUrl'),
	route('/api/v1/url-two', 'baseUrl2'),
	route('/api/v1/helper', 'request'),
	route('/api/v1/ctor', 'constructor'),
	route('/api/v1/contracts', 'operationContracts'),
	route('/api/v1/object', '__proto__'),
	route('/api/v1/thenable', 'then'),
	route('/api/v1/class', 'class'),
	route('/api/v1/one', 'duplicate'),
	route('/api/v1/two', 'duplicate'),
	route('/api/v1/domain', '1-domain'),
	route('/api/v1/foo-bar'),
	route('/api/v1/foo/bar'),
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
							properties: { field: { type: 'string' } },
							required: ['field'],
						},
					},
					'multipart/form-data': { schema: { type: 'object' } },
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
]);

const consumer = `import { Response } from './client.ts';
export async function inputs(client: Response) {
  const init = { operationPath: { init: 'example' }, operationQuery: { body: false }, operationHeaders: { 'If-Match': 'tag' } };
  await client.update({ ...init, body: { mode: 'add', entries: [{ value: null }] } });
  // @ts-expect-error body is required
  await client.update(init);
  // @ts-expect-error defaulted priority is still a number
  await client.update({ ...init, body: { mode: 'remove', entries: [], priority: '1' } });
  // @ts-expect-error enum and nested array inputs are typed
  await client.update({ ...init, body: { mode: 'another', entries: [{ value: true }] } });
  // @ts-expect-error path parameter is a string
  await client.update({ ...init, operationPath: { init: 4 }, body: { mode: 'add', entries: [] } });
  await client.postOptional();
  await client.postOptional({ body: false });
  await client.postProtocol({ body: { field: 'hello world' } });
  await client.postProtocol({ contentType: 'multipart/form-data', body: new FormData() });
  await client.postProvider({ body: '{ "unmodified": true }' });
}
`;

const probe = `import assert from 'node:assert/strict';
import { Response as Client } from './client.ts';
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
  const url = new URL(request.url);
  return Response.json({ path: url.pathname, query: url.search, method: request.method, body: await request.text(), match: request.headers.get('If-Match'), media: request.headers.get('Content-Type') });
} });
try {
  const client = new Client(server.url.origin + '/');
  for (const [name, path] of Object.entries({ baseUrl3: 'url', baseUrl2: 'url-two', request2: 'helper', constructor2: 'ctor', operationContracts2: 'contracts', __proto__2: 'object', then2: 'thenable', class: 'class', duplicate: 'one', duplicate2: 'two', getDomain: 'domain', getFooBar: 'foo-bar', getFooBar2: 'foo/bar' })) {
    assert.equal((await (await client[name]()).json()).path, '/api/v1/' + path);
  }
  assert.equal(await Promise.resolve(client), client);
  const record = { mode: 'add', entries: [{ value: null }] };
  const valid = { operationPath: { init: 'string/key' }, operationQuery: { body: false }, operationHeaders: { 'If-Match': 'tag' } };
  assert.deepEqual(await (await client.update({ ...valid, body: record })).json(), { path: '/api/v1/records/string%2Fkey', query: '?body=false', method: 'PATCH', body: JSON.stringify(record), match: 'tag', media: 'application/json' });
  await assert.rejects(() => client.update(valid), /Required operation body/);
  await assert.rejects(() => client.update({ ...valid, operationHeaders: {}, body: record }), /Required operation header: If-Match/);
  assert.equal((await (await client.postOptional()).json()).body, '');
  assert.equal((await (await client.postOptional({ body: false })).json()).body, 'false');
  assert.equal((await (await client.postProtocol({ body: { field: 'hello world' } })).json()).body, 'field=hello+world');
  const form = new FormData();
  form.set('field', 'test');
  assert.match((await (await client.postProtocol({ contentType: 'multipart/form-data', body: form })).json()).media, /^multipart\\/form-data; boundary=/);
  assert.equal((await (await client.postProvider({ body: '{ "unmodified": true }' })).json()).body, '{ "unmodified": true }');
} finally { await server.stop(true); }
`;

test('collision-safe SDK compiles with required and optional inputs and sends the declared requests', async () => {
	const workspace = await mkdtemp(join(tmpdir(), 'strata-openapi-sdk-'));

	const sdk = renderTypeScriptSdk(spec, '/api/v1', 'Response');

	expect(renderTypeScriptSdk(spec, '/api/v1', 'Response')).toBe(sdk);
	expect(validateOpenApiSpec(spec)).toEqual([
		'Duplicate operationId duplicate on GET /api/v1/two.',
	]);

	try {
		await Promise.all([
			Bun.write(join(workspace, 'client.ts'), sdk),
			Bun.write(join(workspace, 'consumer.ts'), consumer),
			Bun.write(join(workspace, 'probe.ts'), probe),
			Bun.write(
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
					files: ['consumer.ts'],
				}),
			),
		]);

		const compiler = join(import.meta.dir, '../../node_modules/.bin/tsc');

		const compile = Bun.spawnSync([compiler, '-p', 'tsconfig.json'], { cwd: workspace });

		expect(compile.stderr.toString() + compile.stdout.toString()).toBe('');
		expect(compile.exitCode).toBe(0);

		const run = Bun.spawnSync([process.execPath, 'probe.ts'], { cwd: workspace });

		expect(run.stderr.toString() + run.stdout.toString()).toBe('');
		expect(run.exitCode).toBe(0);
		expect(renderTypeScriptSdk(spec, '/api/v1', 'class')).toContain('export class StrataClient');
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

	expect(sdk).toContain('({ "name": string; "parent"?: unknown }) & (');
	expect(sdk).toContain('"amount"?: (number) | null');
	expect(sdk).toContain('"labels"?: { [key: string]: boolean }');
	expect(sdk).toContain('"mode"?: "create" | "edit"');
	expect(sdk).toContain('"reference"?: number | string');
	expect(sdk).toContain('"impossible"?: never');
	expect(sdk).toContain('"untouched"?: unknown');
});
