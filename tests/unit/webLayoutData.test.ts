import { expect, test } from 'bun:test';

test("captured cookie policies preserve owner tokens and reject another owner's flash", async () => {
	const { csrfTokenOptionsFromEnvironment, createCsrfTokenCookie } =
		await import('#core/http/csrfToken');

	const { flashSessionOptionsFromEnvironment, createFlashCookie } =
		await import('#core/http/flashSession');

	const { createWebLayoutDataResolver } = await import('#core/view/webLayoutData');

	const env = {
		APP_ENV: 'development',
		APP_KEY_PREFIX: 'first',
		SESSION_SECRET: 'first-owner-secret',
	};

	const csrf = csrfTokenOptionsFromEnvironment(env);

	const flash = flashSessionOptionsFromEnvironment(env);

	const first = createCsrfTokenCookie(csrf);

	const request = new Request('https://app.test/form', {
		headers: {
			cookie: `${first.cookie.split(';')[0]}; ${createFlashCookie({ level: 'info', message: 'first-only' }, flash).split(';')[0]}`,
		},
	});

	const options = { csrf: { ...csrf }, flash: { ...flash } };

	const resolveFirst = createWebLayoutDataResolver(options);

	options.csrf.secret = 'mutated';
	options.flash.secret = 'mutated';
	const resolveSecond = createWebLayoutDataResolver({
		csrf: csrfTokenOptionsFromEnvironment({
			...env,
			APP_KEY_PREFIX: 'second',
			SESSION_SECRET: 'second-owner-secret',
		}),
		flash: flashSessionOptionsFromEnvironment({
			...env,
			APP_KEY_PREFIX: 'second',
			SESSION_SECRET: 'second-owner-secret',
		}),
	});

	const [firstData, secondData, ownerless] = await Promise.all([
		resolveFirst(request),
		resolveSecond(request),
		createWebLayoutDataResolver()(request),
	]);

	expect(firstData.csrfToken).toBe(first.token);
	expect(firstData.flash).toEqual({ level: 'info', message: 'first-only' });
	expect(secondData.csrfToken).not.toBe(first.token);
	expect(secondData.flash).toBeNull();
	expect(ownerless.csrfToken).toBe('');
	expect(ownerless.flash).toBeNull();
});

test('explicit request cannot borrow CSRF, flash, or nonce from another request context', async () => {
	const { csrfTokenOptionsFromEnvironment, createCsrfTokenCookie } =
		await import('#core/http/csrfToken');

	const { runWithRequestMeta } = await import('#core/http/requestMetaContext');

	const { createWebLayoutDataResolver } = await import('#core/view/webLayoutData');

	const csrf = csrfTokenOptionsFromEnvironment({
		APP_ENV: 'development',
		SESSION_SECRET: 'shared-explicit-policy',
	});

	const proofA = createCsrfTokenCookie(csrf);

	const proofB = createCsrfTokenCookie(csrf);

	const requestA = new Request('https://app.test/a', {
		headers: { cookie: proofA.cookie.split(';')[0] ?? '' },
	});

	const requestB = new Request('https://app.test/b', {
		headers: { cookie: proofB.cookie.split(';')[0] ?? '' },
	});

	const resolve = createWebLayoutDataResolver({ csrf });

	await runWithRequestMeta(
		{
			ipAddress: null,
			userAgent: null,
			request: requestB,
			csrfToken: proofB.token,
			resolveCspNonce: () => 'nonce-b',
			flash: { level: 'info', message: 'only-b' },
		},
		async () => {
			const [explicitA, sameB] = await Promise.all([resolve(requestA), resolve(requestB)]);

			expect(explicitA.csrfToken).toBe(proofA.token);
			expect(explicitA.csrfToken).not.toBe(proofB.token);
			expect(explicitA.cspNonce).toBe('');
			expect(explicitA.flash).toBeNull();
			expect(sameB.csrfToken).toBe(proofB.token);
			expect(sameB.cspNonce).toBe('nonce-b');
			expect(sameB.flash).toEqual({ level: 'info', message: 'only-b' });
		},
	);
});

test('layout without a request cannot adopt unbound request metadata', async () => {
	const { runWithRequestMeta } = await import('#core/http/requestMetaContext');

	const { createWebLayoutDataResolver } = await import('#core/view/webLayoutData');

	const data = await runWithRequestMeta(
		{ ipAddress: null, userAgent: null, resolveCspNonce: () => 'unbound' },
		() => createWebLayoutDataResolver()(),
	);

	expect(data.cspNonce).toBe('');
});

test('reuses the CSRF token already issued for the current request', async () => {
	const { runWithRequestMeta } = await import('#core/http/requestMetaContext');

	const { createWebLayoutDataResolver } = await import('#core/view/webLayoutData');

	const request = new Request('http://example.test/dashboard');

	const resolve = createWebLayoutDataResolver();

	const data = await runWithRequestMeta(
		{
			ipAddress: null,
			userAgent: null,
			request,
			csrfToken: 'issued-token',
			resolveCspNonce: () => 'n-1',
		},
		() => resolve(request),
	);

	expect(data).toMatchObject({ csrfToken: 'issued-token', cspNonce: 'n-1', flash: null });
	expect(data.authUser).toBeNull();

	const withoutToken = await runWithRequestMeta({ ipAddress: null, userAgent: null, request }, () =>
		resolve(request),
	);

	expect(withoutToken).toMatchObject({ csrfToken: '', cspNonce: '' });
});
