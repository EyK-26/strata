import { expect, mock, test } from 'bun:test';

import {
	enterpriseCallbackHost,
	enterpriseFailureResponse,
	enterpriseIdentityBinding,
	recordEnterpriseFailure,
} from '@getstrata/bootstrap/auth/enterpriseIdentity';
import { AuthEvents } from '@getstrata/core/security/securityEvents';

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

	const cases = [
		['oidc', 'start', 'Discovery unavailable', 'unavailable', 'provider-unavailable'],
		['saml', 'state', 'RelayState missing', 'denied', 'browser-state'],
		['oidc', 'cancel', 'Access denied', 'denied', 'provider-cancelled'],
		['saml', 'response', 'InResponseTo mismatch', 'denied', 'request-correlation'],
		['saml', 'response', 'Assertion replay detected', 'denied', 'request-correlation'],
		['oidc', 'response', 'ID token algorithm rejected', 'denied', 'provider-signature'],
		['saml', 'response', 'Signed user profile missing', 'denied', 'provider-signature'],
		['oidc', 'response', 'OIDC ID token email is not verified.', 'denied', 'provider-profile'],
		[
			'saml',
			'response',
			'SAML assertion did not include a stable subject.',
			'denied',
			'provider-profile',
		],
		['oidc', 'response', 'Audience mismatch', 'denied', 'provider-claims'],
		['oidc', 'response', 'OIDC ID token authorized party mismatch.', 'denied', 'provider-claims'],
		['oidc', 'response', 'OIDC ID token access token hash mismatch.', 'denied', 'provider-claims'],
		[
			'oidc',
			'response',
			'OIDC JWKS document did not include signing keys.',
			'denied',
			'provider-signature',
		],
		[
			'saml',
			'response',
			'SAML assertion subject qualifier is invalid.',
			'denied',
			'provider-claims',
		],
		['saml', 'response', 'Bearer recipient invalid', 'denied', 'provider-claims'],
		['oidc', 'response', 'Unexpected empty response', 'denied', 'provider-response'],
	] as const;

	for (const [mechanism, phase, issue] of cases) {
		recordEnterpriseFailure(
			events,
			mechanism,
			phase,
			new Error(`${issue} at https://idp.example.test/callback?code=private`),
		);
	}

	recordEnterpriseFailure(events, 'saml', 'response', { message: 'signature rejected' });
	expect(info).not.toHaveBeenCalled();
	expect(warn.mock.calls).toEqual([
		...cases.map(([mechanism, , , outcome, reason]) => [
			'Security event',
			{ event: 'auth.login', mechanism, outcome, reason },
		]),
		[
			'Security event',
			{ event: 'auth.login', mechanism: 'saml', outcome: 'denied', reason: 'provider-response' },
		],
	]);
});
