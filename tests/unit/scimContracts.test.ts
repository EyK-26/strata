import { expect, test } from 'bun:test';

import { scimOpenApi } from '../../src/bootstrap/auth/scimContracts';

const users = scimOpenApi['/scim/v2/Users'];

const user = scimOpenApi['/scim/v2/Users/:id'];

const media = 'application/scim+json';

const uuid = { type: 'string', format: 'uuid' };

const id = { name: 'id', in: 'path', required: true, schema: uuid } as const;

const etag = { schema: { type: 'string' } };

const location = { schema: { type: 'string', format: 'uri' } };

test('SCIM OpenAPI exposes paging, resource locations and conditional request headers', () => {
	expect(users?.GET?.parameters).toEqual([
		{ name: 'filter', in: 'query', schema: { type: 'string' } },
		{ name: 'startIndex', in: 'query', schema: { type: 'integer', default: 1, minimum: 1 } },
		{
			name: 'count',
			in: 'query',
			schema: { type: 'integer', minimum: 0, maximum: 200, default: 200 },
		},
	]);
	expect(users?.GET?.responses?.[200]?.content?.[media]?.schema).toMatchObject({
		required: ['schemas', 'startIndex', 'totalResults', 'itemsPerPage', 'Resources'],
		properties: {
			Resources: { type: 'array', items: { properties: { id: { ...uuid, readOnly: true } } } },
		},
	});
	expect(user?.GET?.parameters).toEqual([
		id,
		{ name: 'If-None-Match', in: 'header', schema: { type: 'string' } },
	]);
	expect(user?.GET?.responses?.[304]).toEqual({
		description: 'Not modified',
		headers: { ETag: etag, Location: location },
	});
	expect(users?.POST?.responses?.[201]?.headers).toEqual({ ETag: etag, Location: location });
	expect(user?.DELETE?.responses?.[204]).toEqual({ description: 'SCIM user deleted' });

	for (const method of ['PUT', 'PATCH', 'DELETE'] as const) {
		expect(user?.[method]?.parameters).toEqual([
			id,
			{ name: 'If-Match', in: 'header', schema: { type: 'string' } },
		]);
		expect(user?.[method]?.responses?.[412]?.content?.[media]?.schema).toMatchObject({
			required: ['schemas', 'status', 'detail'],
			properties: {
				schemas: { contains: { const: 'urn:ietf:params:scim:api:messages:2.0:Error' } },
			},
		});
	}
});

test('SCIM OpenAPI declares bounded profile and patch bodies under both supported media types', () => {
	for (const operation of [users?.POST, user?.PUT, user?.PATCH]) {
		const request = operation?.requestBody;

		expect(request?.required).toBeTrue();
		expect(Object.keys(request?.content ?? {}).sort()).toEqual(['application/json', media]);
		expect(request?.content['application/json']).toEqual(request?.content[media]);
		expect(operation?.responses?.[415]?.content?.[media]).toBeDefined();
	}

	expect(users?.POST?.requestBody?.content[media]?.schema).toMatchObject({
		required: ['schemas', 'userName'],
		properties: {
			schemas: { contains: { const: 'urn:ietf:params:scim:schemas:core:2.0:User' } },
			userName: { type: 'string', minLength: 1, maxLength: 254 },
			emails: {
				maxItems: 32,
				items: { required: ['value'], properties: { type: { maxLength: 64 } } },
			},
		},
	});
	expect(user?.PATCH?.requestBody?.content[media]?.schema).toMatchObject({
		required: ['schemas', 'Operations'],
		properties: {
			schemas: { contains: { const: 'urn:ietf:params:scim:api:messages:2.0:PatchOp' } },
			Operations: {
				minItems: 1,
				maxItems: 100,
				items: {
					required: ['op'],
					properties: { op: { enum: ['add', 'replace', 'remove'] }, path: { maxLength: 512 } },
				},
			},
		},
	});
});
