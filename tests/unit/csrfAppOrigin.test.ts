import { expect, test } from 'bun:test';

import { passkeyOrigin } from '#bootstrap/auth/passkeyOrigin';
import { HTTP_PERSISTENCE_OPTIONS } from '#bootstrap/httpPersistence';
import { resolveHttpResponseSettings } from '#bootstrap/httpResponseComposition';
import { createCsrfMiddleware } from '#core/http/csrfMiddleware';
import { createCsrfSourceCheck } from '#core/http/csrfOriginPolicy';
import { csrfTokenOptionsFromEnvironment, resolveCsrfToken } from '#core/http/csrfToken';
import { runWithRequestMeta } from '#core/http/requestMetaContext';

import type { RuntimeSettings } from '../../src/bootstrap/config';
import { APPLICATION_SETTINGS } from '../../src/bootstrap/config';
import { ServiceContainer } from '../../src/core/contracts/container';
import { runtimeSettings } from '../helpers/runtimeSettings';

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

function settings(production: boolean, values: Partial<RuntimeSettings>) {
	const container = new ServiceContainer();

	const config = runtimeSettings();

	Object.assign(config, values);

	container.set(APPLICATION_SETTINGS, config);

	const dependencies = createMockDependencies(container, undefined, undefined, undefined, {
		production,
	});

	return () =>
		resolveHttpResponseSettings(dependencies, container.resolve(HTTP_PERSISTENCE_OPTIONS));
}

test('production derives the CSRF source origin from APP_URL only without an explicit target', () => {
	expect(settings(true, { appUrl: 'https://app.example.test/base' })).not.toThrow();
	expect(settings(false, { appUrl: 'not a url' })).not.toThrow();
	expect(
		settings(true, {
			appUrl: 'not a url',
			csrfTargetOrigin: 'https://app.example.test',
		}),
	).not.toThrow();
	expect(settings(true, {})).not.toThrow();
	for (const appUrl of ['not a url', 'ftp://app.example.test']) {
		expect(settings(true, { appUrl: appUrl }), appUrl).toThrow(
			'Production CSRF needs CSRF_TARGET_ORIGIN or an HTTP(S) APP_URL to know the public origin.',
		);
	}
});

test('hosts that hold workspaces accept their own origin alone, under the public scheme', async () => {
	const sources = { appOrigin: 'https://example.test', ownHostOnly: true };

	expect(((await submit(sources, 'https://app.example.test')) as Response).status).toBe(200);

	for (const origin of [
		'https://acme.app.example.test',
		'https://example.test',
		'http://app.example.test',
		'https://app.example.test:8443',
		'https://app.example.test/',
		'null',
		undefined,
	]) {
		expect(await submit(sources, origin), String(origin)).toBe(
			'Cross-site cookie requests are not allowed.',
		);
	}
});

test.each([
	['a proxy that drops the public port', 'https://app.test:8443', 'acme.app.test'],
	['a proxy that names its own port', 'https://app.test', 'acme.app.test:8080'],
	['a port published under another number', 'http://app.test:3000', 'acme.app.test:8080'],
])('%s keeps the forms of a workspace working', (_, appOrigin, host) => {
	const accepts = createCsrfSourceCheck({ appOrigin, ownHostOnly: true });

	const request = new Request('http://127.0.0.1/form', { headers: { host } });

	const { protocol, port } = new URL(appOrigin);

	const linked = `${protocol}//acme.app.test${port && `:${port}`}`;

	expect(accepts(request, linked)).toBe(true);
	expect(accepts(request, `${protocol}//${host}`)).toBe(true);
	expect(accepts(request, linked.replace('acme.', ''))).toBe(false);
	expect(accepts(request, linked.replace('acme.', 'other.'))).toBe(false);
	expect(passkeyOrigin(appOrigin, request, true)).toBe(linked);
});

test('a request whose host cannot be read accepts no source and no passkey', () => {
	const appOrigin = 'https://app.test';

	const request = new Request('http://127.0.0.1/form', {
		headers: { host: 'acme.app.test, app.test' },
	});

	for (const source of [appOrigin, 'https://acme.app.test', null]) {
		expect(createCsrfSourceCheck({ appOrigin, ownHostOnly: true })(request, source)).toBe(false);
	}

	expect(passkeyOrigin(appOrigin, request, true)).toBeNull();
});

test('the forwarded host is the source only when the proxy that sends it is trusted', () => {
	const accepts = createCsrfSourceCheck({ appOrigin: 'https://example.test', ownHostOnly: true });

	const request = new Request('http://internal:3000/form', {
		headers: { host: 'internal:3000', 'x-forwarded-host': 'acme.example.test:443' },
	});

	const sent = (trusted: boolean, origin: string) =>
		runWithRequestMeta({ ipAddress: null, userAgent: null, forwardedHostTrusted: trusted }, () =>
			accepts(request, origin),
		);

	expect(sent(true, 'https://acme.example.test')).toBe(true);
	expect(sent(true, 'https://internal:3000')).toBe(false);
	// Spoofed by a peer that is not a trusted proxy.
	expect(sent(false, 'https://acme.example.test')).toBe(false);
	expect(sent(false, 'https://internal:3000')).toBe(true);
});
