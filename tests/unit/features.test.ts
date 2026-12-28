import { expect, test } from 'bun:test';

import { defineFeatures } from '#core/config/features';

test('features coalesce pending checks within one scope and isolate workspaces and retries', async () => {
	let calls = 0;

	const features = defineFeatures<{ workspaceId: number }>()({
		reports: async (scope) => {
			calls++;

			return scope.workspaceId === 1;
		},
		enabled: () => true,
		paused: () => {
			throw new Error('offline');
		},
	});

	const one = features.for({ workspaceId: 1 });

	expect(await Promise.all([one.active('reports'), one.all('reports', 'enabled')])).toEqual([
		true,
		true,
	]);
	expect(calls).toBe(1);
	expect(await features.for({ workspaceId: 2 }).all('reports', 'enabled')).toBe(false);
	expect(calls).toBe(2);
	await expect(one.active('paused')).rejects.toThrow('offline');
	// @ts-expect-error unknown feature keys are rejected at compile time too.
	expect(await one.active('constructor')).toBe(false);
});
