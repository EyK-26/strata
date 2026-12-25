import { describe, expect, test } from 'bun:test';

import { CORE_CACHE_TOKEN } from '@getstrata/bootstrap/config';
import { createServiceToken } from '@getstrata/core/contracts/token';

import { APPLICATION_SETTINGS } from '../../src/bootstrap/config';
import { ServiceContainer } from '../../src/core/contracts/container';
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

describe('defineApplication context', () => {
	test('publishes the boot settings and one cache to the application context', async () => {
		const { app, environment, cleanup } = await defineTestApplication({}, 'app_context_settings');

		try {
			const booted = await app.boot({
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

				expect(context.dependencies.cache).toBe(context.container.resolve(CORE_CACHE_TOKEN));
				// An unset QUEUE_DRIVER selects, and publishes, the sync driver.
				expect(context.container.resolve(APPLICATION_SETTINGS).redisUrl).toBe(
					environment.REDIS_URL ?? '',
				);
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
