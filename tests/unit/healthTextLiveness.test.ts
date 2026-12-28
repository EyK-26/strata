import { describe, expect, test } from 'bun:test';

import { ServiceContainer } from '../../src/core/contracts/container';
import { healthRoutes } from '../helpers/healthRoutes';

import { createMockDependencies } from './testHelpers';

describe('the liveness probe', () => {
	test('live answers without using a dependency', async () => {
		const base = createMockDependencies(new ServiceContainer());

		let invocations = 0;

		const routes = healthRoutes({
			...base,
			invoke: async () => {
				invocations++;
				throw new Error('Liveness must not use persistence.');
			},
		});

		const response = routes['/live']();

		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(await response.text()).toBe('ok');
		expect(invocations).toBe(0);
	});
});
