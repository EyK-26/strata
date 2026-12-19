import { describe, expect, test } from 'bun:test';

import {
	APP_PORT_CONFIG_KEY,
	CACHE_MAX_ENTRIES_CONFIG_KEY,
	CACHE_TTL_MS_CONFIG_KEY,
	CORE_CACHE_TOKEN,
} from '@getstrata/bootstrap/config';
import { ConfigStore, ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createServiceToken } from '@getstrata/core/contracts/token';

import { defineTestApplication } from '../helpers/definedApplication';

describe('service container', () => {
	test('memoizes singleton services and creates transient bindings', () => {
		const container = new ServiceContainer();

		container.singleton(Singleton, () => ({ marker: Symbol('singleton') }));
		container.bind(Transient, () => ({ marker: Symbol('transient') }));

		const singletonA = container.resolve<{ marker: symbol }>(Singleton);

		const singletonB = container.resolve<{ marker: symbol }>(Singleton);

		const transientA = container.resolve<{ marker: symbol }>(Transient);

		const transientB = container.resolve<{ marker: symbol }>(Transient);

		expect(singletonA).toBe(singletonB);
		expect(transientA).not.toBe(transientB);
		expect(container.has(Singleton)).toBe(true);
		expect(container.has(Transient)).toBe(true);
	});
});

describe('config store', () => {
	test('stores and requires config values', () => {
		const config = new ConfigStore();

		config.set('app.name', 'BunTesting');

		expect(config.get<string>('app.name')).toBe('BunTesting');
		expect(config.getRequired<string>('app.name')).toBe('BunTesting');
		expect(() => config.getRequired('missing.key')).toThrow(
			'Config key "missing.key" is not defined.',
		);
	});
});

describe('defineApp context', () => {
	test('publishes the boot settings, the queue driver and one cache to the provider context', async () => {
		const { app, environment, cleanup } = await defineTestApplication({}, 'app_context_settings');

		try {
			const booted = await app.bootstrapApp({
				environment: {
					...environment,
					PORT: '4100',
					CACHE_TTL_MS: '2500',
					CACHE_MAX_ENTRIES: '25',
					QUEUE_DRIVER: undefined,
				},
			});

			try {
				const { context } = booted;

				expect(context.config.getRequired<number>(APP_PORT_CONFIG_KEY)).toBe(4100);
				expect(context.config.getRequired<number>(CACHE_TTL_MS_CONFIG_KEY)).toBe(2500);
				expect(context.config.getRequired<number>(CACHE_MAX_ENTRIES_CONFIG_KEY)).toBe(25);
				expect(context.dependencies.cache).toBe(context.container.resolve(CORE_CACHE_TOKEN));
				// An unset QUEUE_DRIVER selects, and publishes, the sync driver.
				expect(context.config.get<string>('queue.driver')).toBe('sync');
			} finally {
				expect((await booted.application.stop()).successful).toBe(true);
			}
		} finally {
			await cleanup();
		}
	});
});

const Singleton = createServiceToken<{ marker: symbol }>('singleton');

const Transient = createServiceToken<{ marker: symbol }>('transient');
