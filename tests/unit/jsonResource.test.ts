import { describe, expect, test } from 'bun:test';

import { buildPaginationMeta } from '#core/http/pagination';
import { defineJsonResource, paginatedResourceSchema, serializeDate } from '#core/http/resources';

describe('resource helpers', () => {
	test('serializeDate renders Date instances as ISO strings and passes strings through', () => {
		expect(serializeDate(new Date('2026-01-02T03:04:05.000Z'))).toBe('2026-01-02T03:04:05.000Z');
		expect(serializeDate('2026-01-02')).toBe('2026-01-02');
	});
});

test('paginated resource schemas describe the serialized item and page metadata', async () => {
	const resource = defineJsonResource<{ id: number; draft: boolean }>()({
		id: { schema: { type: 'integer' }, read: ({ id }) => id },
	});

	const schema = paginatedResourceSchema(resource.schema);

	const meta = buildPaginationMeta({ page: 1, perPage: 15, total: 0 });

	const response = Response.json({ data: [], meta: meta });

	expect(await response.json()).toEqual({
		data: [],
		meta: { page: 1, per_page: 15, total: 0, last_page: 1 },
	});
	const entries = {
		data: [{ id: 7, draft: true }].map(resource),
		meta: buildPaginationMeta({ page: 2, perPage: 1, total: 2 }),
	};

	expect(await Response.json({ data: entries.data, meta: entries.meta }).json()).toEqual({
		data: [{ id: 7 }],
		meta: { page: 2, per_page: 1, total: 2, last_page: 2 },
	});
	expect(schema).toMatchObject({
		type: 'object',
		required: ['data', 'meta'],
		properties: {
			data: { type: 'array', items: resource.schema },
			meta: {
				type: 'object',
				required: Object.keys(meta),
				properties: {
					page: { type: 'integer', minimum: 1 },
					per_page: { type: 'integer', minimum: 1 },
					total: { type: 'integer', minimum: 0 },
					last_page: { type: 'integer', minimum: 1 },
				},
			},
		},
	});
});

test('a conditional field is read only when its predicate holds, and is not required', () => {
	let reads = 0;

	const presenter = defineJsonResource<{ name: string; internal?: boolean }>()({
		name: { schema: { type: 'string' }, read: (item) => item.name },
		extra: {
			schema: { type: 'boolean' },
			when: (item) => item.internal === true,
			read: () => {
				reads++;

				return true;
			},
		},
	});

	expect(presenter.schema.required).toEqual(['name']);
	expect(presenter({ name: 'a' })).toEqual({ name: 'a' });
	expect(reads).toBe(0);
	expect(presenter({ name: 'b', internal: true })).toEqual({ name: 'b', extra: true });
});
