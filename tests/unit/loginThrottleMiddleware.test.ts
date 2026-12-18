import { afterAll, describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';

import { createGeneratedSourceApps } from '../helpers/generatedSourceApps';
import { createMemoryLoginThrottleMiddleware, resolveLoginEmail } from '../helpers/loginThrottle';

const generated = createGeneratedSourceApps();

afterAll(generated.close);

const repoRoot = join(import.meta.dir, '../..');

function jsonLogin(email?: string): Request {
	return new Request('http://example.test/api/v1/auth/login', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: email === undefined ? JSON.stringify({}) : JSON.stringify({ email, password: 'secret' }),
	});
}

describe('resolveLoginEmail', () => {
	test('trims and lowercases JSON and form email and clones so the handler can still read the body', async () => {
		const json = jsonLogin(' Demo@Example.COM ');

		await expect(resolveLoginEmail(json)).resolves.toBe('demo@example.com');
		expect(await json.json()).toEqual({ email: ' Demo@Example.COM ', password: 'secret' });

		const form = new Request('http://example.test/login', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: 'email=Demo@Example.COM&password=secret',
		});

		await expect(resolveLoginEmail(form)).resolves.toBe('demo@example.com');
		expect(await form.formData().then((data) => data.get('email'))).toBe('Demo@Example.COM');
	});

	test('missing or invalid JSON body is unknown, not a skip', async () => {
		await expect(resolveLoginEmail(jsonLogin())).resolves.toBe('unknown');
		const invalid = new Request('http://example.test/api/v1/auth/login', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{not-json',
		});

		await expect(resolveLoginEmail(invalid)).resolves.toBe('unknown');
	});
});

describe('createMemoryLoginThrottleMiddleware', () => {
	test('distinct login emails saturate safely and disposal releases local state', async () => {
		const middleware = createMemoryLoginThrottleMiddleware({
			maxAttempts: 1,
			decaySeconds: 60,
			maxBuckets: 1,
		});

		const next = async () => new Response('ok');

		expect((await middleware(jsonLogin('first@example.test'), next)).status).toBe(200);
		expect((await middleware(jsonLogin('other@example.test'), next)).status).toBe(503);
		expect((await middleware(jsonLogin('first@example.test'), next)).status).toBe(429);
		expect(middleware.stats().retainedBuckets).toBe(1);
		middleware.dispose();
		expect(middleware.stats().retainedBuckets).toBe(0);
		expect((await middleware(jsonLogin('first@example.test'), next)).status).toBe(503);
	});

	test('same IP and email share a bucket; a missing-body unknown bucket does not lock out that email', async () => {
		const middleware = createMemoryLoginThrottleMiddleware({
			maxAttempts: 1,
			decaySeconds: 60,
			keyPrefix: 'test-login-email:',
		});

		const next = async () => Response.json({ ok: true });

		await runWithRequestMeta({ ipAddress: '203.0.113.40', userAgent: null }, async () => {
			expect((await middleware(jsonLogin(), next)).status).toBe(200);
			expect((await middleware(jsonLogin('demo@example.com'), next)).status).toBe(200);
			expect((await middleware(jsonLogin('demo@example.com'), next)).status).toBe(429);
			expect((await middleware(jsonLogin('other@example.com'), next)).status).toBe(200);
			expect((await middleware(jsonLogin(), next)).status).toBe(429);
		});
	});
});

describe('shared credential admission', () => {
	test('generated RLS session and token login actions use the same application limiter', async () => {
		const routes = await readFile(join(generated.rls, 'src/routes/api.ts'), 'utf8');

		const auth = await readFile(
			join(generated.rls, 'src/http/controllers/AuthController.ts'),
			'utf8',
		);

		expect(routes).toContain('"/api/v1/auth/login"');
		expect(routes).toContain('"/api/v1/auth/tokens"');
		expect(routes).not.toContain('wrapLogin(');
		// Both workflows reserve through the services' one credential admission before lookup;
		// tests/integration/accountFlows.integration.test.ts pins the order.
		for (const [name, workflow] of [
			['loginWithCookie', 'signIn'],
			['loginWithToken', 'issueToken'],
		]) {
			const action = auth.split(`${name}: BusinessRouteHandler =`)[1]?.split(/^ {2}\w+:/m)[0];

			expect(action).toContain(`authServices.workflows.${workflow}(_ports, request, credentials)`);
			expect(action).toMatch(/if \(outcome\.status === "refused"\) \{\s*return outcome\.response;/);
			expect(action).not.toMatch(/reserveCredential|credentialAdmission|runWithLoginUser/);
		}
	});

	test('all generated API login variants delegate admission to the workflows', async () => {
		const rendered = await readFile(
			join(repoRoot, 'packages/strata-starter/src/auth/renderApiRoutes.ts'),
			'utf8',
		);

		for (const name of ['loginWithToken', 'loginWithCookie']) {
			const action = rendered.split(`'${name}'`)[1]?.split('actions')[0];

			expect(action).toMatch(
				/authServices\.workflows\.(?:signIn|issueToken)\(_ports, request, credentials\)/,
			);
			expect(action).toContain('if (outcome.status === "refused")');
		}
	});
});
