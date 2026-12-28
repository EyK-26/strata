import { expect, mock, test } from 'bun:test';

import {
	enterpriseCallbackHost,
	enterpriseFailureResponse,
	enterpriseIdentityBinding,
	recordEnterpriseFailure,
} from '#bootstrap/auth/enterpriseIdentity';
import { IdentityProviderError } from '#core/auth/identityProviderError';
import { AuthEvents } from '#core/security/securityEvents';

test('enterprise bindings are stable and scoped by workspace, authentication mechanism, provider and subject', () => {
	const binding = enterpriseIdentityBinding(42, 'oidc', 'issuer-a', 'subject-9');

	expect(binding).toEqual({
		providerKey: '03e3f18caa3c4d1ce2e097bff6b598e42bfd71e1f92540cbb4b96d54d87904fd',
		bindingKey: 'sso:dfb097c94c94acd329d928fd5929d0fb57f3258e57ae6b045effa7305ce3326e',
	});
	expect(enterpriseIdentityBinding(42, 'oidc', 'issuer-a', 'subject-9')).toEqual(binding);
	for (const other of [
		enterpriseIdentityBinding(43, 'oidc', 'issuer-a', 'subject-9'),
		enterpriseIdentityBinding(42, 'oidc', 'issuer-a', 'Subject-9'),
	]) {
		expect(other.providerKey).toBe(binding.providerKey);
		expect(other.bindingKey).not.toBe(binding.bindingKey);
	}

	for (const other of [
		enterpriseIdentityBinding(42, 'saml', 'issuer-a', 'subject-9'),
		enterpriseIdentityBinding(42, 'oidc', 'issuer-b', 'subject-9'),
	]) {
		expect(other.providerKey).not.toBe(binding.providerKey);
		expect(other.bindingKey).not.toBe(binding.bindingKey);
	}
});

test('enterprise bindings require verified provider scope and a bounded stable subject', () => {
	for (const input of [
		[1.5, 'oidc', 'issuer', 'subject'],
		[0, 'oidc', 'issuer', 'subject'],
		[Number.MAX_SAFE_INTEGER + 1, 'oidc', 'issuer', 'subject'],
		[1, 'github', 'issuer', 'subject'],
		[1, 'oidc', ' ', 'subject'],
		[1, 'oidc', 'issuer', ' '],
		[1, 'oidc', 'issuer', 'x'.repeat(256)],
	]) {
		expect(() => Reflect.apply(enterpriseIdentityBinding, undefined, input)).toThrow(
			'An enterprise identity requires a workspace, verified provider scope, and stable subject.',
		);
	}

	expect(enterpriseIdentityBinding(1, 'saml', 'issuer', 'x'.repeat(255)).bindingKey).toMatch(
		/^sso:[0-9a-f]{64}$/u,
	);
});

test('enterprise callbacks bind to a normalized authority and restrict HTTP to development loopback', () => {
	expect(enterpriseCallbackHost('https://APP.example.test:8443/sso/callback', true)).toBe(
		'app.example.test:8443',
	);
	expect(enterpriseCallbackHost('https://app.example.test:443/sso/callback', true)).toBe(
		'app.example.test',
	);

	for (const authority of ['localhost:3000', '127.0.0.1:3000', '[::1]:3000']) {
		const url = `http://${authority}/sso/callback`;

		expect(enterpriseCallbackHost(url, false)).toBe(authority);
		expect(() => enterpriseCallbackHost(url, true)).toThrow('Enterprise callbacks require HTTPS');
	}

	for (const url of [
		'http://app.example.test/sso/callback',
		'ftp://localhost/sso/callback',
		'https://user@app.example.test/sso/callback',
		'https://:password@app.example.test/sso/callback',
		'https://app.example.test/sso/callback?query=1',
		'https://app.example.test/sso/callback#fragment',
	]) {
		expect(() => enterpriseCallbackHost(url, false)).toThrow('Enterprise callbacks require HTTPS');
	}
});

test('enterprise login failures give browsers a generic noncacheable redirect and API clients a private error', async () => {
	const browser = enterpriseFailureResponse(
		new Request('https://app.example.test/callback', { headers: { accept: 'TEXT/HTML' } }),
		401,
		'SSO response was rejected.',
	);

	expect(browser.status).toBe(303);
	expect(browser.headers.get('location')).toBe('/login?sso_error=1');
	expect(browser.headers.get('cache-control')).toBe('no-store');
	expect(await browser.text()).toBe('');

	for (const headers of [new Headers({ accept: 'application/json' }), new Headers()]) {
		const response = enterpriseFailureResponse(
			new Request('https://app.example.test/callback', { headers }),
			401,
			'SSO response was rejected.',
		);

		expect(response.status).toBe(401);
		expect(response.headers.get('location')).toBeNull();
		expect(response.headers.get('cache-control')).toBe('private, no-store');
		expect(await response.json()).toEqual({
			code: 'unauthorized',
			error: 'SSO response was rejected.',
		});
	}
});

test('enterprise failure telemetry records only fixed categories for provider errors', () => {
	const info = mock();

	const warn = mock();

	const events = new AuthEvents({ info, warn });

	const detail = 'at https://idp.example.test/callback?code=private';

	const cases = [
		['oidc', 'start', new Error(detail), 'unavailable', 'provider-unavailable'],
		['saml', 'state', undefined, 'denied', 'browser-state'],
		['oidc', 'cancel', undefined, 'denied', 'provider-cancelled'],
		[
			'saml',
			'response',
			new IdentityProviderError('request-correlation', detail),
			'denied',
			'request-correlation',
		],
		[
			'oidc',
			'response',
			new IdentityProviderError('provider-claims', detail),
			'denied',
			'provider-claims',
		],
		// What the words of an error say decides nothing: it may repeat what a provider sent.
		['saml', 'response', new Error(`signature expired ${detail}`), 'denied', 'provider-response'],
		['saml', 'response', { reason: 'provider-signature' }, 'denied', 'provider-response'],
	] as const;

	for (const [mechanism, phase, cause] of cases) {
		recordEnterpriseFailure(events, mechanism, phase, cause);
	}

	expect(info).not.toHaveBeenCalled();
	expect(warn.mock.calls).toEqual(
		cases.map(([mechanism, , , outcome, reason]) => [
			'Security event',
			{ event: 'auth.login', mechanism, outcome, reason },
		]),
	);
});
