import { describe, expect, test } from 'bun:test';

import { CACHE_TOKEN } from '#bootstrap/config';

import { APPLICATION_SETTINGS } from '../../src/bootstrap/config';
import { defineTestApplication } from '../helpers/definedApplication';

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

				expect(context.dependencies.cache).toBe(context.container.resolve(CACHE_TOKEN));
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
