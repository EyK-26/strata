import { expect, test } from 'bun:test';

import { CORE_CONFIG_TOKEN } from '@getstrata/bootstrap/config';
import { ConfigStore, ServiceContainer } from '@getstrata/bootstrap/contracts';
import { HTTP_PERSISTENCE_OPTIONS } from '@getstrata/bootstrap/httpPersistence';
import { resolveHttpResponseSettings } from '@getstrata/bootstrap/httpResponseComposition';

import { createMockDependencies } from './testHelpers';

/** Config entries under the removed provider-path keys, which nothing in the framework writes. */
function strayConfig() {
	const config = new ConfigStore();

	config.set('http.features', {
		viewsEnabled: true,
		publicReadsEnabled: true,
		emailVerificationRequired: true,
		etagEnabled: false,
	});
	config.set('http.responsePolicy', { maxBodyBytes: 7, rateLimitPerMinute: 3 });

	return config;
}

for (const source of ['without HTTP options', 'with HTTP options that omit them'] as const) {
	test(`features and the response policy come only from the caller's HTTP options, ${source}`, () => {
		const dependencies = createMockDependencies(new ServiceContainer());

		const http = dependencies.container.resolve(HTTP_PERSISTENCE_OPTIONS);

		const config = strayConfig();

		dependencies.container.set(CORE_CONFIG_TOKEN, config);

		const settings = resolveHttpResponseSettings(
			dependencies,
			source === 'without HTTP options'
				? undefined
				: { ...http, features: undefined, responsePolicy: undefined },
		);

		expect({
			viewsEnabled: settings.viewsEnabled,
			publicReadsEnabled: settings.publicReadsEnabled,
			emailVerificationRequired: settings.emailVerificationRequired,
			etagEnabled: settings.etagEnabled,
			maxBodyBytes: settings.responsePolicy.maxBodyBytes,
			rateLimitPerMinute: settings.responsePolicy.rateLimitPerMinute,
		}).toEqual({
			viewsEnabled: false,
			publicReadsEnabled: false,
			emailVerificationRequired: false,
			etagEnabled: true,
			maxBodyBytes: 1_048_576,
			rateLimitPerMinute: 120,
		});
	});
}

test('explicit HTTP options supply the features and response policy', () => {
	const dependencies = createMockDependencies(new ServiceContainer());

	const http = dependencies.container.resolve(HTTP_PERSISTENCE_OPTIONS);

	dependencies.container.set(CORE_CONFIG_TOKEN, strayConfig());

	const settings = resolveHttpResponseSettings(dependencies, {
		...http,
		features: {
			viewsEnabled: true,
			publicReadsEnabled: false,
			emailVerificationRequired: true,
			etagEnabled: false,
		},
		responsePolicy: { ...http.responsePolicy, maxBodyBytes: 2048 },
	});

	expect(settings.viewsEnabled).toBe(true);
	expect(settings.emailVerificationRequired).toBe(true);
	expect(settings.etagEnabled).toBe(false);
	expect(settings.responsePolicy.maxBodyBytes).toBe(2048);
});
