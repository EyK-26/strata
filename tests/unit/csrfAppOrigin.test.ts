import { expect, test } from 'bun:test';

import { CORE_CONFIG_TOKEN, CSRF_TARGET_ORIGIN_CONFIG_KEY } from '@getstrata/bootstrap/config';
import { ConfigStore, ServiceContainer } from '@getstrata/bootstrap/contracts';
import { HTTP_PERSISTENCE_OPTIONS } from '@getstrata/bootstrap/httpPersistence';
import { resolveHttpResponseSettings } from '@getstrata/bootstrap/httpResponseComposition';
import { createCsrfMiddleware } from '@getstrata/core/http/csrfMiddleware';
import { csrfTokenOptionsFromEnvironment, resolveCsrfToken } from '@getstrata/core/http/csrfToken';

import { createMockDependencies } from './testHelpers';

const token = csrfTokenOptionsFromEnvironment({
	APP_ENV: 'local',
	SESSION_SECRET: 'csrf-app-origin-secret-of-sufficient-length',
});

/** A form POST behind TLS offload: the server sees http, the browser sends its https origin. */
async function submit(options: Parameters<typeof createCsrfMiddleware>[0], origin?: string) {
	const issued = resolveCsrfToken(new Request('http://app.example.test/form'), token);

	const cookie = issued.cookie?.split(';')[0] ?? '';

	const request = new Request('http://app.example.test/form', {
		method: 'POST',
		headers: { cookie, ...(origin === undefined ? {} : { origin }) },
		body: new URLSearchParams({ _token: issued.token }),
	});

	try {
		return await createCsrfMiddleware({ token, ...options })(
			request,
			async () => new Response('ok'),
		);
	} catch (error) {
		return error instanceof Error ? error.message : 'unexpected';
	}
}

test('an app origin is accepted alongside the request origin, never instead of a target', async () => {
	const appOrigin = 'https://app.example.test';

	expect(await submit({}, appOrigin)).toBe('Cross-site cookie requests are not allowed.');
	expect(((await submit({ appOrigin }, appOrigin)) as Response).status).toBe(200);
	expect(((await submit({ appOrigin }, 'http://app.example.test')) as Response).status).toBe(200);
	for (const origin of ['https://evil.example.test', `${appOrigin}/`, 'null', undefined]) {
		expect(await submit({ appOrigin }, origin), String(origin)).toBe(
			'Cross-site cookie requests are not allowed.',
		);
	}

	// An explicit target keeps its own strict policy; the app origin cannot widen it.
	expect(await submit({ appOrigin, targetOrigin: 'https://other.example.test' }, appOrigin)).toBe(
		'Unrecognized request host.',
	);
	expect(() => createCsrfMiddleware({ token, appOrigin: 'https://app.example.test/path' })).toThrow(
		'CSRF targetOrigin must be a single HTTP(S) origin',
	);
});

function settings(production: boolean, values: Record<string, string>) {
	const container = new ServiceContainer();

	const config = new ConfigStore();

	for (const [key, value] of Object.entries(values)) {
		config.set(key, value);
	}

	container.set(CORE_CONFIG_TOKEN, config);

	const dependencies = createMockDependencies(container, undefined, undefined, undefined, {
		production,
	});

	return () =>
		resolveHttpResponseSettings(dependencies, container.resolve(HTTP_PERSISTENCE_OPTIONS));
}

test('production derives the CSRF source origin from APP_URL only without an explicit target', () => {
	expect(settings(true, { 'app.url': 'https://app.example.test/base' })).not.toThrow();
	expect(settings(false, { 'app.url': 'not a url' })).not.toThrow();
	expect(
		settings(true, {
			'app.url': 'not a url',
			[CSRF_TARGET_ORIGIN_CONFIG_KEY]: 'https://app.example.test',
		}),
	).not.toThrow();
	expect(settings(true, {})).not.toThrow();
	for (const appUrl of ['not a url', 'ftp://app.example.test']) {
		expect(settings(true, { 'app.url': appUrl }), appUrl).toThrow(
			'Production CSRF needs CSRF_TARGET_ORIGIN or an HTTP(S) APP_URL to know the public origin.',
		);
	}
});
