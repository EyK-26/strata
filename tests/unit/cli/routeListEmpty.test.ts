import { afterEach, describe, expect, mock, test } from 'bun:test';

import { captureConsole } from './helpers';

afterEach(() => {
	mock.restore();
});

describe('routeListCommand without routes', () => {
	test('reports that no routes are registered instead of printing an empty table', async () => {
		mock.module('../../../src/cli/commands/registerOpenApiRoutes', () => ({
			registerOpenApiRoutes: async () => [],
		}));

		const { routeListCommand } = await import('../../../src/cli/commands/routeList');

		const output = captureConsole();

		try {
			await routeListCommand();
		} finally {
			output.restore();
		}

		expect(output.logs).toEqual(['No routes registered.']);
		expect(output.errors).toEqual([]);
	});
});
