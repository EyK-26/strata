import { describe, expect, test } from 'bun:test';

import { compileRouteMap, getRouteInventory } from '@getstrata/bootstrap/routePlan';
import { generateOpenApiSpec, renderTypeScriptSdk } from '@getstrata/core/openapi/generator';
import type { OpenApiOperation } from '@getstrata/core/openapi/registeredRoute';
import { validateOpenApiSpec } from '@getstrata/core/openapi/validate';

const metadata: OpenApiOperation = {
	summary: 'Create an order',
	parameters: [
		{
			name: 'Idempotency-Key',
			in: 'header',
			required: true,
			schema: { type: 'string', minLength: 16 },
		},
	],
	requestBody: {
		required: true,
		content: {
			'application/json': {
				schema: { type: 'object', properties: { quantity: { type: 'integer' } } },
			},
		},
	},
	responses: {
		'200': {
			description: 'Accepted',
			content: {
				'application/json': { schema: { type: 'object', properties: { id: { type: 'integer' } } } },
			},
		},
		'409': { description: 'Conflicting identity' },
	},
};

describe('application OpenAPI metadata', () => {
	test('registration preserves operation metadata without changing runtime handlers', () => {
		const handler = () => new Response('ok');

		const routes = compileRouteMap(
			{ '/api/v1/orders': { GET: handler, POST: handler } },
			{ middleware: ['api'], metadata: { '/api/v1/orders': { POST: metadata } } },
		);

		expect(routes['/api/v1/orders']).toHaveProperty('POST', handler);
		const spec = generateOpenApiSpec(getRouteInventory(routes));

		expect(spec.paths['/api/v1/orders']?.post).toMatchObject(metadata);
		expect(spec.paths['/api/v1/orders']?.get).not.toHaveProperty('parameters');
		expect(validateOpenApiSpec(spec)).toEqual([]);
		const sdk = renderTypeScriptSdk(spec);

		expect(sdk).toContain('operationHeaders: { "Idempotency-Key": string }');
		expect(sdk).toContain('headers.set("Idempotency-Key"');
		expect(sdk).toContain('async getOrders(init: globalThis.RequestInit = {})');
	});
	test('reports invalid path and duplicate header parameters', () => {
		const spec = generateOpenApiSpec([
			{
				method: 'GET',
				path: '/things/:id',
				middleware: [],
				openApi: {
					parameters: [
						{ name: 'id', in: 'path', schema: { type: 'integer' } },
						{ name: 'Key', in: 'header', schema: { type: 'string' } },
						{ name: 'key', in: 'header', schema: { type: 'string' } },
					],
				},
			},
		]);

		expect(validateOpenApiSpec(spec).join('\n')).toContain('required');
		expect(validateOpenApiSpec(spec).join('\n')).toContain('Duplicate');
	});
});

test('generated SDK requires and sends declared headers without losing native headers', async () => {
	const { mkdtemp, writeFile, rm } = await import('node:fs/promises');

	const { tmpdir } = await import('node:os');

	const { join } = await import('node:path');

	const directory = await mkdtemp(join(tmpdir(), 'strata-openapi-'));

	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			return Response.json({
				key: request.headers.get('Idempotency-Key'),
				auth: request.headers.get('Authorization'),
				method: request.method,
				contentType: request.headers.get('Content-Type'),
				body: await request.json(),
			});
		},
	});

	try {
		const spec = generateOpenApiSpec([
			{ method: 'POST', path: '/api/v1/orders', middleware: [], openApi: metadata },
		]);

		const sdk = renderTypeScriptSdk(spec);

		await writeFile(join(directory, 'client.ts'), sdk);
		const loaded = await import(join(directory, 'client.ts'));

		const Client = Object.values(loaded).find((value) => typeof value === 'function') as new (
			url: string,
		) => {
			postOrders(
				init: Omit<RequestInit, 'body'> & {
					operationHeaders: { 'Idempotency-Key': string };
					body: { quantity?: number };
				},
			): Promise<Response>;
		};

		const client = new Client(`http://localhost:${server.port}`);

		const response = await client.postOrders({
			operationHeaders: { 'Idempotency-Key': 'stable-checkout-key' },
			headers: new Headers({ Authorization: 'Bearer fixture' }),
			body: { quantity: 3 },
		});

		expect(await response.json()).toEqual({
			key: 'stable-checkout-key',
			auth: 'Bearer fixture',
			method: 'POST',
			contentType: 'application/json',
			body: { quantity: 3 },
		});
		await expect(client.postOrders({} as never)).rejects.toThrow('Required operation header');
		await writeFile(
			join(directory, 'types.ts'),
			`${sdk}\nconst client = new ${Object.keys(loaded)[0]}();\n// @ts-expect-error Required operation header is missing\nclient.postOrders({body:{}});\nclient.postOrders({operationHeaders: {"Idempotency-Key":"key"}, body:{quantity:3}});\n`,
		);
		const compiler = Bun.spawn(
			[
				'bun',
				'x',
				'--no-install',
				'tsc',
				'--ignoreConfig',
				'--noEmit',
				'--strict',
				'--skipLibCheck',
				'--lib',
				'ES2022,DOM',
				join(directory, 'types.ts'),
			],
			{ stdout: 'pipe', stderr: 'pipe' },
		);

		const [exit, output, errors] = await Promise.all([
			compiler.exited,
			new Response(compiler.stdout).text(),
			new Response(compiler.stderr).text(),
		]);

		expect(output + errors).toBe('');
		expect(exit).toBe(0);
	} finally {
		server.stop(true);
		await rm(directory, { recursive: true, force: true });
	}
});

test('SDK retains response-only contracts and encodes declared path/query parameters', async () => {
	const { mkdtemp, writeFile, rm } = await import('node:fs/promises');

	const { tmpdir } = await import('node:os');

	const { join } = await import('node:path');

	const directory = await mkdtemp(join(tmpdir(), 'strata-sdk-path-'));

	const server = Bun.serve({
		port: 0,
		fetch(request) {
			return Response.json({
				path: new URL(request.url).pathname,
				query: new URL(request.url).searchParams.get('filter'),
			});
		},
	});

	try {
		const spec = generateOpenApiSpec([
			{
				method: 'GET',
				path: '/api/v1/items/:item_id2',
				middleware: [],
				openApi: {
					parameters: [
						{ name: 'item_id2', in: 'path', required: true, schema: { type: 'string' } },
						{ name: 'filter', in: 'query', schema: { type: 'string' } },
					],
					responses: { '200': { description: 'Item' } },
				},
			},
			{
				method: 'GET',
				path: '/api/v1/response-only',
				middleware: [],
				openApi: {
					responses: {
						'200': {
							description: 'Response contract',
							content: { 'application/json': { schema: { type: 'boolean' } } },
						},
					},
				},
			},
		]);

		expect(validateOpenApiSpec(spec)).toEqual([]);
		const sdk = renderTypeScriptSdk(spec);

		expect(sdk).toContain('"Response contract"');
		await writeFile(join(directory, 'client.ts'), sdk);
		const loaded = await import(join(directory, 'client.ts'));

		const Client = Object.values(loaded).find((value) => typeof value === 'function') as new (
			url: string,
		) => {
			getItemsItemid2(init: {
				operationPath: { item_id2: string };
				operationQuery?: { filter: string };
			}): Promise<Response>;
		};

		const client = new Client(`http://localhost:${server.port}`);

		expect(
			await (
				await client.getItemsItemid2({
					operationPath: { item_id2: 'id/safe' },
					operationQuery: { filter: 'space value' },
				})
			).json(),
		).toEqual({ path: '/api/v1/items/id%2Fsafe', query: 'space value' });
		await expect(client.getItemsItemid2({} as never)).rejects.toThrow(
			'Required operation path parameter',
		);
	} finally {
		server.stop(true);
		await rm(directory, { recursive: true, force: true });
	}
});

test('publishes executable route templates once with an origin-relative server', () => {
	const handler = () => Response.json({ id: 1 });

	const routes = compileRouteMap({
		'/api/v1/items/:id': { GET: handler },
		'/directory/:name': { GET: handler, HEAD: handler },
	});

	const spec = generateOpenApiSpec(getRouteInventory(routes));

	expect(spec.servers).toEqual([{ url: '/', description: 'Strata API' }]);
	expect(spec.paths['/api/v1/items/{id}']).toMatchObject({
		get: { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }] },
	});
	expect(spec.paths['/api/v1/items/{id}']).not.toHaveProperty('head');
	expect(spec.paths['/directory/{name}']).toHaveProperty('head');
	expect(validateOpenApiSpec(spec)).toEqual([]);
});
