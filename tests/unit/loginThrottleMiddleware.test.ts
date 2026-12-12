import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
	createMemoryLoginThrottleMiddleware,
	resolveLoginEmail,
} from '@getstrata/core/http/loginThrottleMiddleware';
import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { resetMemoryLoginThrottleForTests } from '@getstrata/core/testing';

import { createGeneratedSourceApps } from '../helpers/generatedSourceApps';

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
	afterEach(() => {
		resetMemoryLoginThrottleForTests();
	});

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
	test('generated RLS login and JWT actions use the same application limiter', async () => {
		const routes = await readFile(join(generated.rls, 'src/routes/api.ts'), 'utf8');

		const auth = await readFile(
			join(generated.rls, 'src/http/controllers/AuthController.ts'),
			'utf8',
		);

		expect(routes).toContain('"/api/v1/auth/login"');
		expect(routes).toContain('"/api/auth/token"');
		expect(routes).not.toContain('wrapLogin(');
		for (const name of ['loginWithToken', 'loginWithJwt']) {
			const action = auth.split(`${name}: BusinessRouteHandler =`)[1]?.split(/^ {2}\w+:/m)[0];

			expect(action).toMatch(/credentialAdmission\(request, email\)[\s\S]*runWithLoginUser\(/);
		}
	});

	test('all generated API login variants admit the credential before lookup', async () => {
		const rendered = await readFile(
			join(repoRoot, 'packages/strata-starter/src/auth/renderApiRoutes.ts'),
			'utf8',
		);

		for (const name of ['loginWithToken', 'loginWithJwt', 'loginWithCookie']) {
			const action = rendered.split(`'${name}'`)[1]?.split('return runWithLoginUser')[0];

			expect(action).toContain('credentialAdmission(request, email)');
			expect(action).toContain('if (refused)');
		}
	});
});
