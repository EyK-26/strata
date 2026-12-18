import { describe, expect, test } from 'bun:test';

import {
	collectProviders,
	createAppContext,
	createApplicationContext,
} from '@getstrata/bootstrap/context';
import type { ServiceProvider } from '@getstrata/bootstrap/contracts';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';

import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

const contextOptions = () => ({
	connection: 'main',
	definition: {
		providers: [],
		services: createDatabaseBindings({
			default: 'main',
			connections: { main: UNOPENED_POSTGRES },
		}),
	},
});

describe('application context guards', () => {
	test('untyped callers must pass an explicit definition and connection', () => {
		expect(() => createApplicationContext([], undefined as never)).toThrow(
			new TypeError('Explicit application definition and connection are required.'),
		);
	});

	test('untyped callers pass an explicit provider list and environment, with no ambient default', async () => {
		await expect(createAppContext(undefined as never, contextOptions())).rejects.toThrow(
			new TypeError('createAppContext needs an explicit provider list.'),
		);
		for (const [modules, environment] of [
			[[], undefined],
			[[], null],
			[[], 'APP_ENV=test'],
			[undefined, {}],
		] as const) {
			expect(() => collectProviders(modules as never, environment as never)).toThrow(
				new TypeError('collectProviders needs the modules and an explicit environment.'),
			);
		}
	});

	test('providers cannot register cleanup for an unknown shutdown phase', async () => {
		let registered = false;

		const provider: ServiceProvider = {
			name: 'bad-phase',
			register({ onCleanup }) {
				onCleanup(() => {}, 'shutdown' as never);
				registered = true;
			},
		};

		await expect(createAppContext([provider], contextOptions())).rejects.toThrow(
			new TypeError('Unknown provider cleanup phase.'),
		);
		expect(registered).toBe(false);
	});
});
