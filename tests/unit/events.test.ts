import { describe, expect, test } from 'bun:test';

import { EventBus, modelEventName } from '@getstrata/core/events';

describe('EventBus', () => {
	test('dispatches events to registered listeners in registration order', async () => {
		const bus = new EventBus();

		const order: string[] = [];

		const event = modelEventName('task', 'created');

		expect(event).toBe('task.created');
		bus.listen(event, () => {
			order.push('first');
		});
		bus.listen(event, () => {
			order.push('second');
		});

		await bus.dispatch(event, { id: 1 });

		expect(order).toEqual(['first', 'second']);
	});

	test('returns an unsubscribe function', async () => {
		const bus = new EventBus();

		let count = 0;

		const unsubscribe = bus.listen('comment.created', () => {
			count += 1;
		});

		await bus.dispatch('comment.created', { id: 3 });
		unsubscribe();
		await bus.dispatch('comment.created', { id: 4 });

		expect(count).toBe(1);
	});

	test('keeps other listeners when one unsubscribes', async () => {
		const bus = new EventBus();

		let firstCount = 0;

		let secondCount = 0;

		const unsubscribeFirst = bus.listen('shared.event', () => {
			firstCount += 1;
		});

		bus.listen('shared.event', () => {
			secondCount += 1;
		});

		unsubscribeFirst();
		await bus.dispatch('shared.event', { id: 1 });

		expect(firstCount).toBe(0);
		expect(secondCount).toBe(1);
	});

	test('supports async listeners', async () => {
		const bus = new EventBus();

		const order: string[] = [];

		bus.listen('project.deleted', async () => {
			await Bun.sleep(5);
			order.push('listener');
		});

		await bus.dispatch('project.deleted', { id: 2 });

		expect(order).toEqual(['listener']);
	});

	test('no-ops when dispatching events without listeners', async () => {
		const bus = new EventBus();

		await expect(bus.dispatch('missing.event', { id: 1 })).resolves.toBeUndefined();
	});

	test('exposes a single event API without aliases or unrelated transaction listeners', () => {
		const bus = new EventBus();

		for (const name of [
			'on',
			'emit',
			'listenTransactional',
			'hasTransactionalListeners',
			'dispatchTransactional',
		]) {
			expect(name in bus).toBe(false);
		}
	});

	test('delivers in order after synchronous and asynchronous failures and reports both causes', async () => {
		const bus = new EventBus();

		const first = new Error('first failure');

		const second = new Error('second failure');

		const seen: string[] = [];

		bus.listen('mail.sent', () => {
			seen.push('first');
			throw first;
		});
		bus.listen('mail.sent', async () => {
			await Promise.resolve();
			seen.push('second');
			throw second;
		});
		bus.listen('mail.sent', () => {
			seen.push('third');
		});

		const failure: unknown = await bus.dispatch('mail.sent', {}).catch((error: unknown) => error);

		expect(seen).toEqual(['first', 'second', 'third']);
		expect(failure).toBeInstanceOf(AggregateError);
		expect((failure as AggregateError).errors).toEqual([first, second]);
	});

	test('an old unsubscribe cannot remove a new subscription to the same event', async () => {
		const bus = new EventBus();

		const seen: unknown[] = [];

		const off = bus.listen('mail.sent', () => {});

		off();
		bus.listen('mail.sent', (payload) => {
			seen.push(payload);
		});
		off();
		await bus.dispatch('mail.sent', 1);
		expect(seen).toEqual([1]);
	});

	test('repeated unsubscribe cannot remove a re-registered handler while other listeners remain', async () => {
		const bus = new EventBus();

		const seen: string[] = [];

		const listener = () => {
			seen.push('re-registered');
		};

		bus.listen('mail.sent', () => {
			seen.push('permanent');
		});
		const off = bus.listen('mail.sent', listener);

		off();
		bus.listen('mail.sent', listener);
		off();
		await bus.dispatch('mail.sent', null);
		expect(seen).toEqual(['permanent', 're-registered']);
	});

	test('subscription changes during dispatch apply to the next dispatch', async () => {
		const bus = new EventBus();

		const seen: string[] = [];

		const replacement = () => {
			seen.push('replacement');
		};

		bus.listen('mail.sent', () => {
			unsubscribe();
			bus.listen('mail.sent', replacement);
		});
		const unsubscribe = bus.listen('mail.sent', () => {
			seen.push('original');
		});

		await bus.dispatch('mail.sent', 1);
		expect(seen).toEqual(['original']);
		await bus.dispatch('mail.sent', 2);
		expect(seen).toEqual(['original', 'replacement']);
	});
});

test('events public surface retains caller-owned dispatch and excludes ambient ownership', async () => {
	const surface = await import('@getstrata/core/events');

	expect(surface.EventBus).toBe(EventBus);
	expect(surface.modelEventName).toBe(modelEventName);
	for (const name of [
		'eventBus',
		'readSharedEventBus',
		'dispatchModelEvent',
		'runWithDeferredModelEvents',
		'afterCommit',
		'onDeferredModelRollback',
	]) {
		expect(name in surface).toBe(false);
	}

	const first = new EventBus();

	const second = new EventBus();

	let count = 0;

	first.listen(modelEventName('owned', 'created'), () => {
		count++;
	});
	await second.dispatch(modelEventName('owned', 'created'), {});
	expect(count).toBe(0);
	await first.dispatch(modelEventName('owned', 'created'), {});
	expect(count).toBe(1);
});
