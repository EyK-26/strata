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
import { defineJob, Job, type QueueDispatcher, snapshotQueuePayload } from '@getstrata/core/queue';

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
	const events = fakeEvents();

	const data = { id: 1 };

	await events.driver.dispatch('created', data);
	data.id = 2;
	events.assertDispatched('created', { id: 1 });
	events.assertDispatched('created');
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

class RecountTasksJob extends Job<{ projectId: number }> {
	static override readonly jobName = 'tasks.recount';
	override async handle(): Promise<void> {}
}

class ArchiveTasksJob extends Job<{ projectId: number }> {
	override async handle(): Promise<void> {}
}

const ImportTasksJob = defineJob({
	name: 'tasks.import',
	dependencies: {},
	handle(_payload: { projectId: number }) {},
});

/** Application code: every dispatch builds its own job instance. */
async function completeTask(queue: QueueDispatcher, projectId: number) {
	await queue.dispatch(new RecountTasksJob(), { projectId });
}

test('queue fake matches jobs by class, not by instance', async () => {
	const queue = fakeQueue();

	queue.assertNothingPushed();
	const payload = { projectId: 1 };

	await completeTask(queue.driver, payload.projectId);
	await completeTask(queue.driver, 2);
	await queue.driver.dispatch(new ImportTasksJob(), { projectId: 3 });
	queue.assertPushed(RecountTasksJob);
	queue.assertPushed(RecountTasksJob, { projectId: 2 });
	queue.assertPushed(RecountTasksJob, (sent: { projectId: number }) => sent.projectId > 1);
	queue.assertPushed(ImportTasksJob, { projectId: 3 });
	queue.assertPushed(ImportTasksJob);
	queue.assertPushedTimes(RecountTasksJob, 2);
	queue.assertPushedTimes(ArchiveTasksJob, 0);
	queue.assertNotPushed(ArchiveTasksJob);
	queue.assertNotPushed(RecountTasksJob, { projectId: 3 });
	expect(() => queue.assertPushed(ArchiveTasksJob)).toThrow('ArchiveTasksJob');
	// A payload mismatch reports that the job was pushed, and with what.
	expect(() => queue.assertPushed(RecountTasksJob, { projectId: 9 })).toThrow(
		/was pushed 2 time\(s\), but no payload matched[\s\S]*projectId: 1[\s\S]*projectId: 2/,
	);
	expect(() => queue.assertNotPushed(RecountTasksJob)).toThrow();
	expect(() => queue.assertPushedTimes(RecountTasksJob, 1)).toThrow();
	expect(() => queue.assertNothingPushed()).toThrow();
});

test('event, mail and storage fakes assert absence and counts', async () => {
	const events = fakeEvents();

	events.assertNothingDispatched();
	await events.driver.dispatch('task.done', { id: 1 });
	await events.driver.dispatch('task.done', { id: 2 });
	events.assertDispatched('task.done', (task: { id: number }) => task.id === 2);
	events.assertDispatchedTimes('task.done', 2);
	events.assertNotDispatched('task.failed');
	events.assertNotDispatched('task.done', { id: 3 });
	expect(() => events.assertDispatched('task.done', { id: 3 })).toThrow(
		'was dispatched 2 time(s), but no payload matched',
	);
	expect(() => events.assertDispatched('task.failed')).toThrow('Expected event "task.failed".');
	expect(() => events.assertNotDispatched('task.done')).toThrow();
	expect(() => events.assertDispatchedTimes('task.done', 1)).toThrow();
	expect(() => events.assertNothingDispatched()).toThrow();

	const mail = fakeMail();

	mail.assertNothingSent();
	await mail.driver.send({ to: 'a@example.test', subject: 'Hi', body: 'Hello' });
	mail.assertSentTimes((message) => message.subject === 'Hi', 1);
	mail.assertSentTimes((message) => message.subject === 'Bye', 0);
	mail.assertNotSent((message) => message.subject === 'Bye');
	expect(() => mail.assertNotSent((message) => message.subject === 'Hi')).toThrow();
	expect(() => mail.assertSentTimes(() => true, 2)).toThrow();
	expect(() => mail.assertNothingSent()).toThrow();

	const storage = fakeStorage();

	storage.assertNothingStored();
	storage.assertMissing('report');
	await storage.driver.put('report', 'done');
	expect(() => storage.assertMissing('report')).toThrow();
	expect(() => storage.assertNothingStored()).toThrow();
});

test('queue fake rejects the payloads production rejects and bounds what it reports', async () => {
	const queue = fakeQueue();

	const job = new ArchiveTasksJob();

	const payloads = [{ projectId: 1, at: new Date() }, { projectId: undefined }, [1]];

	for (const payload of payloads) {
		let production: unknown;

		try {
			snapshotQueuePayload(payload);
		} catch (error) {
			production = error;
		}

		expect(production).toBeInstanceOf(TypeError);
		await expect(
			Reflect.apply(queue.driver.dispatch, queue.driver, [job, payload]),
		).rejects.toThrow((production as TypeError).message);
	}

	queue.assertNothingPushed();

	for (let projectId = 1; projectId <= 7; projectId++) {
		await queue.driver.dispatch(new ArchiveTasksJob(), { projectId });
	}

	expect(() => queue.assertPushed(ArchiveTasksJob, { projectId: 0 })).toThrow('...and 2 more');
});
