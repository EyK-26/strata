import { expect, test } from 'bun:test';

import { FormRequest } from '@getstrata/core/http/formRequest';
import { defineJsonResource, resourceController } from '@getstrata/core/http/resources';
import { required, stringRule } from '@getstrata/core/validation/rules';

test('one CRUD contract validates, paginates, excludes hidden readers and shares the public schema', async () => {
	type Item = { name: string; internal?: boolean };

	let reads = 0;

	const presenter = defineJsonResource<Item>()({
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
	class Store extends FormRequest.rules({ name: [required(), stringRule()] }) {}

	class Update extends Store {}

	const values: Item[] = [];

	const { actions, controller } = resourceController({
		requests: { store: Store, update: Update },
		resource: presenter,
		controller: {
			index() {
				return {
					paginate: async ({ page, perPage }) => ({
						data: values,
						meta: { page, per_page: perPage, total: values.length, last_page: 1 },
					}),
				};
			},
			store(value) {
				values.push(value);

				return value;
			},
			show(record) {
				return record;
			},
			update(value, record) {
				return Object.assign(record, value);
			},
			destroy(record) {
				values.splice(values.indexOf(record), 1);
			},
		},
	});

	expect(actions.store.openApi.body.schema).toEqual(Store.schema);
	expect(actions.update.openApi.body).toBe(Update);
	expect(actions.show.etag).toBe(true);
	const post = (body: unknown) =>
		new Request('https://app.test/', {
			method: 'POST',
			body: JSON.stringify(body),
			headers: { 'content-type': 'application/json' },
		});

	await expect(controller.store(post({}))).rejects.toThrow();
	expect(values).toHaveLength(0);
	const stored = await controller.store(post({ name: 'Book', internal: true }));

	expect(stored.status).toBe(201);
	expect(stored.headers.get('cache-control')).toBe('private, no-store');
	expect(await stored.json()).toEqual({ name: 'Book' });
	const page = await controller.index(new Request('https://app.test/?per_page=3'));

	expect(await page.json()).toMatchObject({ data: [{ name: 'Book' }], meta: { per_page: 3 } });
	expect(reads).toBe(0);
	const row = values[0];

	if (!row) {
		throw Error('Missing fixture');
	}

	row.internal = true;
	const req = new Request('https://app.test/');

	expect(await (await controller.show(req, row)).json()).toEqual({ name: 'Book', extra: true });
	expect(await (await controller.update(post({ name: 'New' }), row)).json()).toEqual({
		name: 'New',
		extra: true,
	});
	expect((await controller.destroy(req, row)).status).toBe(204);
	expect(values).toEqual([]);
});
