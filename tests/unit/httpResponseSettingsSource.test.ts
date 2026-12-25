import { expect, test } from 'bun:test';

import { HTTP_PERSISTENCE_OPTIONS } from '@getstrata/bootstrap/httpPersistence';
import { resolveHttpResponseSettings } from '@getstrata/bootstrap/httpResponseComposition';

import { APPLICATION_SETTINGS } from '../../src/bootstrap/config';
import { ServiceContainer } from '../../src/core/contracts/container';
import { runtimeSettings } from '../helpers/runtimeSettings';

import { createMockDependencies } from './testHelpers';

for (const source of ['without HTTP options', 'with HTTP options that omit them'] as const) {
	test(`features and the response policy come only from the caller's HTTP options, ${source}`, () => {
		const dependencies = createMockDependencies(new ServiceContainer());

		const http = dependencies.container.resolve(HTTP_PERSISTENCE_OPTIONS);

		dependencies.container.set(APPLICATION_SETTINGS, runtimeSettings());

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

	dependencies.container.set(APPLICATION_SETTINGS, runtimeSettings());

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

test('a form redirects only to a page of the configured public origin', () => {
	const dependencies = createMockDependencies(new ServiceContainer());

	const http = dependencies.container.resolve(HTTP_PERSISTENCE_OPTIONS);

	const settings = resolveHttpResponseSettings(dependencies, {
		...http,
		flash: { secret: 'a-secret-of-sufficient-length', cookieName: 'flash', production: true },
		csrf: { ...http.csrf, targetOrigin: 'https://public.test/' },
	});

	const request = new Request('http://internal.test/profile');

	expect(settings.forms?.acceptsOrigin(request, 'https://public.test')).toBe(true);
	expect(settings.forms?.acceptsOrigin(request, 'http://internal.test')).toBe(false);
});

test('a page of the public origin of production is a page of this application', () => {
	const dependencies = createMockDependencies(new ServiceContainer());

	const http = dependencies.container.resolve(HTTP_PERSISTENCE_OPTIONS);

	const settings = resolveHttpResponseSettings(dependencies, {
		...http,
		flash: { secret: 'a-secret-of-sufficient-length', cookieName: 'flash', production: true },
		csrf: { ...http.csrf, appOrigin: 'https://public.test' },
	});

	const request = new Request('http://internal.test/profile');

	expect(settings.forms?.acceptsOrigin(request, 'https://public.test')).toBe(true);
	expect(settings.forms?.acceptsOrigin(request, 'http://internal.test')).toBe(true);
	expect(settings.forms?.acceptsOrigin(request, 'https://evil.test')).toBe(false);
});
