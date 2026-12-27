import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import { createLayoutData } from '#bootstrap/layoutData';
import { runWithAuthContext } from '#core/auth/authContext';
import { ValidationError } from '#core/errors/http';
import { createCsrfLifecycle, createCsrfMiddleware } from '#core/http/csrfMiddleware';
import {
	createCsrfTokenCookie,
	resolveCsrfTokenForRequest,
	verifyCsrfTokenValue,
} from '#core/http/csrfToken';
import { flashSessionOptionsFromEnvironment } from '#core/http/flashSession';
import { currentRequestMeta } from '#core/http/requestMetaContext';
import { createWebErrorMiddleware } from '#core/http/response';

import { withJsonErrorHandling } from '../helpers/jsonErrors';

const options = {
	secret: 'native-csrf-lifecycle-fixture-secret-at-least-32-characters',
	cookieName: 'lifecycle_csrf',
	production: false,
};

const HOUR = 60 * 60 * 1000;

/** Signed native-format fixture; Bun verifies authenticity before the renewal scenario. */
function issuedAgo(age: number) {
	const bytes = Buffer.from(createCsrfTokenCookie(options).token, 'base64url');

	assert.equal(bytes.length, 64);
	bytes.writeBigUInt64BE(BigInt(Date.now() - age), 0);
	createHmac('sha256', options.secret).update(bytes.subarray(0, 32)).digest().copy(bytes, 32);
	const token = bytes.toString('base64url');

	assert.equal(verifyCsrfTokenValue(token, options), age < HOUR);

	return token;
}

const pair = (token: string) => `${options.cookieName}=${encodeURIComponent(token)}`;

function cookieToken(response: Response) {
	const cookies = response.headers
		.getSetCookie()
		.filter((cookie) => cookie.startsWith(`${options.cookieName}=`));

	expect(cookies).toHaveLength(1);
	const value = cookies[0]?.split(';')[0];

	assert.ok(value);

	return decodeURIComponent(value.slice(value.indexOf('=') + 1));
}

async function fixture(work: (origin: string) => Promise<void>) {
	const lifecycle = createCsrfLifecycle({ token: options });

	const middleware = createCsrfMiddleware({ token: options });

	const exempt = createCsrfMiddleware({ token: options, exempt: true });

	const layout = createLayoutData(
		{ csrf: options, flash: flashSessionOptionsFromEnvironment({ APP_ENV: 'test' }) },
		{},
	);

	const errors = createWebErrorMiddleware({
		enabled: true,
		production: true,
		render: async (input) => {
			assert.ok(input.request);

			const token = resolveCsrfTokenForRequest(input.request, options);

			return `<form><input name="_token" value="${token}"></form>`;
		},
	});

	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;

			const source =
				path === '/session-api'
					? 'session'
					: path === '/bearer-api'
						? 'bearer'
						: path === '/basic-api'
							? 'basic'
							: null;

			const run = () =>
				runWithAuthContext(source ? { isActive: true, authVersion: 0, id: 7 } : null, source, () =>
					(path === '/explicit-protocol' ? exempt : middleware)(request, async () => {
						if (path === '/throw-form') {
							throw new ValidationError('Invalid form');
						}

						if (path === '/token' || path === '/nested-token') {
							const render = async () => {
								const token = resolveCsrfTokenForRequest(request, options);

								expect(resolveCsrfTokenForRequest(request, options)).toBe(token);
								expect(currentRequestMeta().csrfToken).toBe(token);

								return Response.json({ token });
							};

							return path === '/nested-token' ? middleware(request, render) : render();
						}

						if (path === '/form' || path === '/submit-form') {
							const data = await layout(request);

							assert.ok(typeof data.csrfToken === 'string');

							return new Response(`<form><input name="_token" value="${data.csrfToken}"></form>`, {
								status: path === '/submit-form' ? 422 : 200,
								headers: { 'set-cookie': 'other=preserved; HttpOnly; SameSite=Lax' },
							});
						}

						return Response.json({ accepted: true });
					}),
				);

			return lifecycle(request, () =>
				path === '/throw-form' ? errors(request, run) : withJsonErrorHandling(run)(),
			);
		},
	});

	try {
		await work(server.url.origin);
	} finally {
		await server.stop(true);
	}
}

test('native responses stay cookieless until token demand', async () => {
	await fixture(async (origin) => {
		for (const path of ['/plain', '/api/read', '/health', '/auth/saml/acs']) {
			const response = await fetch(origin + path);

			expect(response.status).toBe(200);
			expect(response.headers.getSetCookie()).toEqual([]);
			await response.text();
		}

		for (const method of ['HEAD', 'OPTIONS']) {
			const response = await fetch(`${origin}/plain`, { method });

			expect(response.headers.getSetCookie()).toEqual([]);
			await response.text();
		}

		for (const path of ['/token', '/nested-token', '/form']) {
			const response = await fetch(origin + path);

			const token = cookieToken(response);

			expect(verifyCsrfTokenValue(token, options)).toBe(true);

			if (path === '/form') {
				expect(await response.text()).toContain(`name="_token" value="${token}"`);
				expect(response.headers.getSetCookie()).toHaveLength(2);
			} else {
				expect(await response.json()).toEqual({ token });
			}
		}
	});
});

test('native cookie mutations require token and Origin', async () => {
	await fixture(async (origin) => {
		const token = createCsrfTokenCookie(options).token;

		for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
			for (const path of ['/plain', '/session-api']) {
				const missing = await fetch(origin + path, { method });

				expect(missing.status).toBe(403);
				await missing.text();
				const accepted = await fetch(origin + path, {
					method,
					headers: { cookie: pair(token), 'x-csrf-token': token, origin },
				});

				expect(accepted.status).toBe(200);
				expect(accepted.headers.getSetCookie()).toEqual([]);
				await accepted.text();
			}
		}

		for (const path of ['/bearer-api', '/basic-api']) {
			const response = await fetch(origin + path, { method: 'POST' });

			expect(response.status).toBe(200);
			expect(response.headers.getSetCookie()).toEqual([]);
			await response.text();
		}

		const rejectedHeaders: Record<string, string>[] = [
			{ authorization: 'Bearer unverified', cookie: pair(token), origin },
			{ cookie: pair(token), 'x-csrf-token': token, origin: 'https://other.invalid' },
		];

		for (const headers of rejectedHeaders) {
			const response = await fetch(`${origin}/plain`, { method: 'POST', headers });

			expect(response.status).toBe(403);
			await response.text();
		}
	});
});

test('native renewal aligns rendered forms and token JSON with their cookie', async () => {
	await fixture(async (origin) => {
		const fresh = issuedAgo(10 * 60 * 1000);

		const old = issuedAgo(50 * 60 * 1000);

		const expired = issuedAgo(61 * 60 * 1000);

		const reused = await fetch(`${origin}/token`, { headers: { cookie: pair(fresh) } });

		expect(await reused.json()).toEqual({ token: fresh });
		expect(reused.headers.getSetCookie()).toEqual([]);
		for (const path of ['/token', '/nested-token', '/form']) {
			const response = await fetch(origin + path, { headers: { cookie: pair(old) } });

			const renewed = cookieToken(response);

			expect(renewed).not.toBe(old);

			if (path === '/form') {
				expect(await response.text()).toContain(`name="_token" value="${renewed}"`);
			} else {
				expect(await response.json()).toEqual({ token: renewed });
			}
		}

		const expiredResponse = await fetch(`${origin}/token`, {
			headers: { cookie: pair(expired) },
		});

		expect(cookieToken(expiredResponse)).not.toBe(expired);
		await expiredResponse.text();
		const plain = await fetch(`${origin}/session-api`, {
			method: 'POST',
			headers: { cookie: pair(old), 'x-csrf-token': old, origin },
		});

		expect(plain.status).toBe(200);
		expect(plain.headers.getSetCookie()).toEqual([]);
		await plain.text();
		for (const path of ['/submit-form', '/throw-form']) {
			const response = await fetch(origin + path, {
				method: 'POST',
				headers: { accept: 'text/html', cookie: pair(old), origin },
				body: new URLSearchParams({ _token: old }),
			});

			expect(response.status).toBe(422);
			const renewed = cookieToken(response);

			expect(renewed).not.toBe(old);
			expect(await response.text()).toContain(`name="_token" value="${renewed}"`);
		}
	});
});

test('only explicit route policy exempts protocol POSTs', async () => {
	await fixture(async (origin) => {
		for (const path of ['/auth/saml/acs', '/scim/v2/Users', '/billing/webhooks/stripe']) {
			const response = await fetch(origin + path, { method: 'POST' });

			expect(response.status).toBe(403);
			await response.text();
		}

		const response = await fetch(`${origin}/explicit-protocol`, { method: 'POST' });

		expect(response.status).toBe(200);
		expect(response.headers.getSetCookie()).toEqual([]);
		await response.text();
	});
});

test('outer lifecycle honors established proofs and public responses', async () => {
	const lifecycle = createCsrfLifecycle({ token: options });

	for (const source of ['bearer', 'basic'] as const) {
		const request = new Request('http://example.test/api/token');

		const response = await lifecycle(request, () =>
			runWithAuthContext({ isActive: true, authVersion: 0, id: 7 }, source, async () =>
				Response.json({ token: resolveCsrfTokenForRequest(request, options) }),
			),
		);

		expect(response.headers.getSetCookie()).toEqual([]);
		await response.text();
	}

	for (const exempt of [false, true]) {
		const response = await createCsrfLifecycle({ exempt })(
			new Request('http://example.test/health'),
			async () => new Response('ok'),
		);

		expect(await response.text()).toBe('ok');
		expect(response.headers.getSetCookie()).toEqual([]);
	}
});
