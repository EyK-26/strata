import { expect, spyOn, test } from 'bun:test';

import { createApplication } from '@getstrata/core/runtime/application';

import { ResourceJournal } from '../../src/core/runtime/resourceJournal';
import { bounded, deferred, pending, resource } from '../fixtures/applicationOwnershipSupport';

test('resource-free request tasks allocate no journal groups across overlapping applications', async () => {
	const events: string[] = [];

	const ready = deferred();

	const applications = [createApplication({ providers: [] }), createApplication({ providers: [] })];

	await Promise.all(applications.map((app) => app.start()));
	const executionResources = spyOn(ResourceJournal.prototype, 'createExecutionResources');

	const acquisitions = spyOn(ResourceJournal.prototype, 'acquire');

	try {
		const running = applications.flatMap((app, index) =>
			Array.from({ length: 16 }, () =>
				app.run({ kind: 'request' }, async () => {
					await ready.promise;

					return index;
				}),
			),
		);

		await pending(Promise.all(running));
		ready.resolve();
		expect(await Promise.all(running)).toEqual([...Array(16).fill(0), ...Array(16).fill(1)]);
		expect(executionResources).toHaveBeenCalledTimes(0);
		expect(acquisitions).toHaveBeenCalledTimes(0);

		for (const [index, app] of applications.entries()) {
			await app.run({ kind: 'request' }, (scope) =>
				scope.acquire(resource(`app-${index}`, events)),
			);
		}

		expect(executionResources).toHaveBeenCalledTimes(2);
		expect(acquisitions).toHaveBeenCalledTimes(2);
		expect(events.filter((event) => event.endsWith('.close'))).toEqual([
			'app-0.close',
			'app-1.close',
		]);
	} finally {
		ready.resolve();
		executionResources.mockRestore();
		acquisitions.mockRestore();
		await Promise.all(applications.map((app) => app.stop()));
	}
});

test('a child that starts before its parent acquires a resource still closes before the parent', async () => {
	const events: string[] = [];

	const childStarted = deferred();

	const parentAcquired = deferred();

	const childClosing = deferred();

	const releaseChild = deferred();

	const app = createApplication({ providers: [] });

	await app.start();
	const operation = app.run({ kind: 'request' }, async (parent) => {
		const child = parent.spawn(async (scope) => {
			childStarted.resolve();
			await parentAcquired.promise;
			await scope.acquire(
				resource('child', events, {
					async close() {
						events.push('child.close:start');
						childClosing.resolve();
						await releaseChild.promise;
						events.push('child.close:end');
					},
				}),
			);

			return 'child done';
		});

		await childStarted.promise;
		await parent.acquire(resource('parent', events));
		parentAcquired.resolve();

		return child;
	});

	try {
		await bounded(childClosing.promise);
		const stopping = app.stop();

		await pending(stopping);
		await pending(operation);
		expect(events).toEqual([
			'parent.open',
			'child.open',
			'child.stop',
			'child.drain',
			'child.flush',
			'child.close:start',
			'parent.stop',
			'parent.drain',
		]);

		releaseChild.resolve();
		expect(await bounded(operation)).toEqual({ ok: true, value: 'child done' });
		expect((await bounded(stopping)).successful).toBe(true);
		expect(app.stop()).toBe(stopping);
		expect(events).toEqual([
			'parent.open',
			'child.open',
			'child.stop',
			'child.drain',
			'child.flush',
			'child.close:start',
			'parent.stop',
			'parent.drain',
			'child.close:end',
			'parent.flush',
			'parent.close',
		]);
	} finally {
		parentAcquired.resolve();
		releaseChild.resolve();
		await app.stop();
	}
});
