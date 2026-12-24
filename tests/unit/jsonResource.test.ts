import { describe, expect, test } from 'bun:test';

import { buildPaginationMeta, paginatedResponse } from '@getstrata/core/http/pagination';
import {
	defineJsonResource,
	JsonResource,
	paginatedResourceSchema,
	paginateResource,
	serializeDate,
	toPaginatedResourceCollection,
	toResourceCollection,
	whenLoaded,
} from '@getstrata/core/http/resources';

describe('JsonResource', () => {
	test('wraps toArray output and supports when/whenLoaded/additional', () => {
		const model = {
			name: 'Ada',
			loaded(name: string) {
				return name === 'role' ? { name: 'admin' } : undefined;
			},
			toArray() {
				return { name: 'Ada' };
			},
		};

		const resource = JsonResource.make(model).additional({ meta: { ok: true } });

		expect(resource.when(true, 'yes')).toBe('yes');
		expect(resource.when(false, 'no')).toBeUndefined();
		expect(resource.whenLoaded('role')).toEqual({ name: 'admin' });
		expect(resource.whenLoaded('missing')).toBeUndefined();
		expect(resource.toResponse()).toEqual({
			data: { name: 'Ada' },
			meta: { ok: true },
		});
		expect(whenLoaded(model, 'role', (value) => (value as { name: string }).name)).toBe('admin');
	});

	test('whenLoaded returns null for a loaded empty relation without calling transform', () => {
		const model = {
			loaded(name: string) {
				return name === 'position' ? null : undefined;
			},
		};

		const resource = JsonResource.make(model);

		let called = false;

		expect(
			resource.whenLoaded('position', () => {
				called = true;

				return { id: 1 };
			}),
		).toBeNull();
		expect(called).toBe(false);
		expect(resource.whenLoaded('missing', () => ({ id: 1 }))).toBeUndefined();
		expect(whenLoaded(model, 'position', () => ({ id: 1 }))).toBeNull();
		expect(JsonResource.make(null).whenLoaded('position')).toBeUndefined();
	});

	test('whenLoaded ignores resources without a callable loaded and binds callable ones', () => {
		expect(JsonResource.make({ loaded: 'role' }).whenLoaded('role')).toBeUndefined();
		expect(JsonResource.make({ name: 'Ada' }).whenLoaded('role')).toBeUndefined();
		expect(JsonResource.make('Ada').whenLoaded('role')).toBeUndefined();

		const relations: Record<string, unknown> = { role: 'admin' };

		const callable = Object.assign(() => undefined, {
			relations,
			loaded(this: { relations: Record<string, unknown> }, name: string) {
				return this.relations[name];
			},
		});

		expect(JsonResource.make(callable).whenLoaded('role')).toBe('admin');
	});

	test('rejects a malformed toArray method when preparing the response', () => {
		expect(() => JsonResource.make({ id: 1, toArray: 'invalid' }).toResponse()).toThrow(
			new TypeError('Resource toArray must be a function.'),
		);
		expect(JsonResource.make({ id: 1 }).toResponse()).toEqual({ data: { id: 1 } });
	});

	test('subclasses read their own static wrap', () => {
		class UserResource extends JsonResource<{ id: number }> {
			static override wrap = 'user';
		}

		expect(new UserResource({ id: 1 }).toResponse()).toEqual({ user: { id: 1 } });
	});

	test('collection and unwrap', () => {
		JsonResource.wrap = null;
		const bare = new JsonResource({ id: 1 });

		expect(bare.toResponse()).toEqual({ id: 1 });
		JsonResource.wrap = 'data';

		const collection = JsonResource.collection([{ id: 1 }, { id: 2 }]);

		expect(collection.toArray()).toEqual({
			data: [{ id: 1 }, { id: 2 }],
		});
		expect(collection.toResponse()).toEqual({
			data: [{ id: 1 }, { id: 2 }],
		});
	});

	test('unwrapped collections still nest items under data', () => {
		JsonResource.wrap = null;

		try {
			const collection = JsonResource.collection([JsonResource.make({ id: 1 }), { id: 2 }]);

			expect(collection.additional({ links: {} }).toResponse()).toEqual({
				data: [{ id: 1 }, { id: 2 }],
				links: {},
			});
		} finally {
			JsonResource.wrap = 'data';
		}
	});
});

describe('resource helpers', () => {
	test('serializeDate renders Date instances as ISO strings and passes strings through', () => {
		expect(serializeDate(new Date('2026-01-02T03:04:05.000Z'))).toBe('2026-01-02T03:04:05.000Z');
		expect(serializeDate('2026-01-02')).toBe('2026-01-02');
	});

	test('toResourceCollection and toPaginatedResourceCollection transform each item', () => {
		const items = [{ id: 1 }, { id: 2 }];

		expect(toResourceCollection(items, (item) => item.id * 10)).toEqual([10, 20]);
		expect(toPaginatedResourceCollection(items, { total: 2 }, (item) => `#${item.id}`)).toEqual({
			data: ['#1', '#2'],
			meta: { total: 2 },
		});
	});
});

test('paginated resource schemas describe the serialized item and page metadata', async () => {
	const resource = defineJsonResource<{ id: number; draft: boolean }>()({
		id: { schema: { type: 'integer' }, read: ({ id }) => id },
	});

	const schema = paginatedResourceSchema(resource.schema);

	const meta = buildPaginationMeta({ page: 1, perPage: 15, total: 0 });

	const response = paginatedResponse([], meta);

	expect(await response.json()).toEqual({
		data: [],
		meta: { page: 1, per_page: 15, total: 0, last_page: 1 },
	});
	const entries = toPaginatedResourceCollection(
		[{ id: 7, draft: true }],
		buildPaginationMeta({ page: 2, perPage: 1, total: 2 }),
		resource,
	);

	expect(await paginatedResponse(entries.data, entries.meta).json()).toEqual({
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

test('a handler writing its own response can paginate the query its request asks for', async () => {
	const asked: unknown[] = [];

	const response = await paginateResource(
		new Request('http://localhost/items?page=2&per_page=5'),
		{
			paginate: async (options) => {
				asked.push(options);

				return {
					data: [{ id: 6, secret: 'x' }],
					meta: { page: 2, per_page: 5, total: 6, last_page: 2 },
				};
			},
		},
		({ id }) => ({ id }),
	);

	expect(asked).toEqual([expect.objectContaining({ page: 2, perPage: 5 })]);
	expect(await response.json()).toMatchObject({ data: [{ id: 6 }], meta: { total: 6 } });
});
