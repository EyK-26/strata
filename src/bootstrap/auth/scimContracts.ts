import type {
	OpenApiOperation,
	OpenApiParameter,
	OpenApiResponse,
	OpenApiRouteMap,
	OpenApiSchema,
} from '@getstrata/core/openapi/registeredRoute';

import {
	SCIM_EMAIL_LIMIT,
	SCIM_EMAIL_TYPE_LIMIT,
	SCIM_ERROR,
	SCIM_LIMIT,
	SCIM_LIST,
	SCIM_MEDIA,
	SCIM_NAME_FIELDS,
	SCIM_PATCH,
	SCIM_PATCH_LIMIT,
	SCIM_PATCH_OPERATIONS,
	SCIM_PATCH_PATH_LIMIT,
	SCIM_ROOT,
	SCIM_TEXT_LIMIT,
	SCIM_USER,
} from './scimProtocol';

function schemaIdentifiers(identifier: string): OpenApiSchema {
	return { type: 'array', items: { type: 'string' }, contains: { const: identifier } };
}

const SHORT_TEXT = { type: 'string', minLength: 1, maxLength: SCIM_TEXT_LIMIT };

const profileFields = {
	userName: SHORT_TEXT,
	externalId: SHORT_TEXT,
	name: {
		type: 'object',
		properties: Object.fromEntries(SCIM_NAME_FIELDS.map((name) => [name, SHORT_TEXT])),
	},
	displayName: SHORT_TEXT,
	active: { type: 'boolean' },
	emails: {
		type: 'array',
		maxItems: SCIM_EMAIL_LIMIT,
		items: {
			type: 'object',
			properties: {
				value: { ...SHORT_TEXT, format: 'email' },
				type: { ...SHORT_TEXT, maxLength: SCIM_EMAIL_TYPE_LIMIT },
				primary: { type: 'boolean' },
			},
			required: ['value'],
		},
	},
};

const SCIM_RESOURCE: OpenApiSchema = {
	type: 'object',
	properties: {
		...profileFields,
		schemas: schemaIdentifiers(SCIM_USER),
		id: { type: 'string', format: 'uuid', readOnly: true },
		meta: {
			type: 'object',
			properties: {
				resourceType: { const: 'User' },
				location: { type: 'string', format: 'uri' },
				version: { type: 'string' },
				created: { type: 'string', format: 'date-time' },
				lastModified: { type: 'string', format: 'date-time' },
			},
			required: ['resourceType', 'location', 'version', 'created', 'lastModified'],
		},
	},
	required: ['schemas', 'id', 'userName', 'active', 'name', 'displayName', 'emails', 'meta'],
};

const SCIM_LIST_RESPONSE: OpenApiSchema = {
	type: 'object',
	properties: {
		schemas: schemaIdentifiers(SCIM_LIST),
		startIndex: { type: 'integer', minimum: 1 },
		totalResults: { type: 'integer', minimum: 0 },
		itemsPerPage: { type: 'integer', minimum: 0, maximum: SCIM_LIMIT },
		Resources: { type: 'array', items: SCIM_RESOURCE },
	},
	required: ['schemas', 'startIndex', 'totalResults', 'itemsPerPage', 'Resources'],
};

const SCIM_FAILURE: OpenApiSchema = {
	type: 'object',
	properties: {
		schemas: schemaIdentifiers(SCIM_ERROR),
		status: { type: 'string' },
		detail: { type: 'string' },
		scimType: { type: 'string' },
	},
	required: ['schemas', 'status', 'detail'],
};

function requestBody(schema: OpenApiSchema): NonNullable<OpenApiOperation['requestBody']> {
	return { required: true, content: { [SCIM_MEDIA]: { schema }, 'application/json': { schema } } };
}

const profileBody = requestBody({
	type: 'object',
	properties: { ...profileFields, schemas: schemaIdentifiers(SCIM_USER) },
	required: ['schemas', 'userName'],
});

const patchBody = requestBody({
	type: 'object',
	properties: {
		schemas: schemaIdentifiers(SCIM_PATCH),
		Operations: {
			type: 'array',
			minItems: 1,
			maxItems: SCIM_PATCH_LIMIT,
			items: {
				type: 'object',
				properties: {
					op: { type: 'string', enum: [...SCIM_PATCH_OPERATIONS] },
					path: { ...SHORT_TEXT, maxLength: SCIM_PATCH_PATH_LIMIT },
					value: {},
				},
				required: ['op'],
			},
		},
	},
	required: ['schemas', 'Operations'],
});

function describe(description: string, schema = SCIM_FAILURE): OpenApiResponse {
	return { description, content: { [SCIM_MEDIA]: { schema } } };
}

const userResponse: OpenApiResponse = {
	...describe('SCIM user resource', SCIM_RESOURCE),
	headers: {
		ETag: { schema: { type: 'string' } },
		Location: { schema: { type: 'string', format: 'uri' } },
	},
};

const id: OpenApiParameter = {
	name: 'id',
	in: 'path',
	required: true,
	schema: { type: 'string', format: 'uuid' },
};

const ifMatch: OpenApiParameter = { name: 'If-Match', in: 'header', schema: { type: 'string' } };

const ifNoneMatch: OpenApiParameter = {
	name: 'If-None-Match',
	in: 'header',
	schema: { type: 'string' },
};

const invalid = describe('Invalid SCIM request');

const missing = describe('SCIM user not found');

const conflict = describe('A supplied identifier is unavailable');

const media = describe('Unsupported SCIM media type');

const stale = describe('If-Match precondition failed');

export const scimOpenApi: OpenApiRouteMap = {
	[`${SCIM_ROOT}/Users`]: {
		GET: {
			summary: 'List SCIM users',
			tags: ['SCIM'],
			parameters: [
				{ name: 'filter', in: 'query', schema: { type: 'string' } },
				{ name: 'startIndex', in: 'query', schema: { type: 'integer', default: 1, minimum: 1 } },
				{
					name: 'count',
					in: 'query',
					schema: { type: 'integer', minimum: 0, maximum: SCIM_LIMIT, default: SCIM_LIMIT },
				},
			],
			responses: { 200: describe('SCIM user list', SCIM_LIST_RESPONSE), 400: invalid },
		},
		POST: {
			summary: 'Provision a SCIM user',
			tags: ['SCIM'],
			requestBody: profileBody,
			responses: { 201: userResponse, 400: invalid, 409: conflict, 415: media },
		},
	},
	[`${SCIM_ROOT}/Users/:id`]: {
		GET: {
			summary: 'Read a SCIM user',
			tags: ['SCIM'],
			parameters: [id, ifNoneMatch],
			responses: {
				200: userResponse,
				304: { description: 'Not modified', headers: userResponse.headers },
				404: missing,
			},
		},
		PUT: {
			summary: 'Replace a SCIM user',
			tags: ['SCIM'],
			parameters: [id, ifMatch],
			requestBody: profileBody,
			responses: {
				200: userResponse,
				400: invalid,
				404: missing,
				409: conflict,
				412: stale,
				415: media,
			},
		},
		PATCH: {
			summary: 'Update a SCIM user',
			tags: ['SCIM'],
			parameters: [id, ifMatch],
			requestBody: patchBody,
			responses: {
				200: userResponse,
				400: invalid,
				404: missing,
				409: conflict,
				412: stale,
				415: media,
			},
		},
		DELETE: {
			summary: 'Delete a SCIM user',
			tags: ['SCIM'],
			parameters: [id, ifMatch],
			responses: { 204: { description: 'SCIM user deleted' }, 404: missing, 412: stale },
		},
	},
};
