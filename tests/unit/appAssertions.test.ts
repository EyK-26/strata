import { expect, test } from 'bun:test';

import {
	assertDatabaseCount,
	assertDatabaseEmpty,
	assertDatabaseHas,
	assertDatabaseMissing,
	assertModelExists,
	assertModelMissing,
	assertResponse,
	assertSoftDeleted,
	fakeEvents,
	fakeMail,
	fakeQueue,
	fakeStorage,
} from '@getstrata/bootstrap/testing';

test('fluent responses distinguish missing keys, status codes and exact dotted validation keys', async () => {
	const data = { ids: [5] };

	const r = await assertResponse(Promise.resolve(Response.json(data, { status: 201 })));

	r.assertCreated().assertJson(data).assertJsonPath('ids.0', 5);
	expect(() => r.assertJsonPath('ids.1', undefined)).toThrow('Missing');
	expect(() => r.assertJsonPath('constructor', Object)).toThrow();
	expect(() => r.assertForbidden()).toThrow();
	(await assertResponse(new Response())).assertOk();
	(await assertResponse(new Response(null, { status: 403 }))).assertForbidden();
	(await assertResponse(new Response(null, { status: 404 }))).assertNotFound();
	(await assertResponse(Response.redirect('https://app.test/new', 303))).assertRedirect(
		'https://app.test/new',
	);
	const validation = await assertResponse(
		Response.json({ details: { 'items.0': ['Missing'], empty: [] } }, { status: 422 }),
	);

	validation.assertValidationErrors('items.0');
	expect(() => validation.assertValidationErrors('empty')).toThrow();
});
test('database assertions use selected queries and read persisted model state', async () => {
	const query = { exists: async () => true, onlyTrashed: () => query, count: async () => 1 };

	await assertDatabaseHas(query);
	await assertSoftDeleted(query);
	await assertDatabaseCount(query, 1);
	await assertDatabaseEmpty({ count: async () => 0 });
	await assertDatabaseMissing({ exists: async () => false });
	await expect(assertDatabaseMissing(query)).rejects.toThrow();
	const model = { find: async (id: number) => (id === 3 ? { id } : null) };

	await assertModelExists(model, 3);
	await assertModelMissing(model, 4);
	await expect(assertModelMissing(model, 3)).rejects.toThrow();
});
test('effect doubles record snapshots and isolate application instances', async () => {
	const mail = fakeMail();

	await mail.driver.send({ to: 'someone@example.test', subject: 'Hello', body: 'Hi' });
	mail.assertSent((m) => m.subject === 'Hello');
	expect(() => fakeMail().assertSent(() => true)).toThrow();
	const job = { handle: async () => {} };

	const q = fakeQueue();

	const events = fakeEvents();

	const data = { id: 1 };

	await q.driver.dispatch(job, data);
	await events.driver.dispatch('created', data);
	data.id = 2;
	events.assertDispatched('created', { id: 1 });
	events.assertDispatched('created');
	q.assertPushed(job, { id: 1 });
	q.assertPushed(job);
	expect(() => q.assertPushed(job, data)).toThrow();
	expect(() => events.assertDispatched('created', data)).toThrow();
	const store = fakeStorage();

	const bytes = new Uint8Array([5]);

	await store.driver.put('key', bytes);
	bytes[0] = 1;
	const read = await store.driver.get('key');

	expect(read?.[0]).toBe(5);
	store.assertExists('key');
	await store.driver.delete('key');
	expect(await store.driver.exists('key')).toBe(false);
	expect(await store.driver.get('key')).toBeNull();
	await store.driver.put('other', 'hi');
	await expect(store.driver.get('other', { signal: AbortSignal.abort() })).rejects.toThrow();
});
