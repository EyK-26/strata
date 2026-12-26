import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';

import { buildModuleRoutes } from '#bootstrap/buildModuleRoutes';
import { defineRoutes, get, post, redirect } from '#bootstrap/routes';
import { createInProcessHandler } from '#bootstrap/web/server';
import { ValidationError } from '#core/errors/http';
import { CookieJar, cookieJarOptionsFromEnvironment } from '#core/http/cookieJar';
import { createCsrfTokenCookie, csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import { flashSessionOptionsFromEnvironment } from '#core/http/flashSession';

import { ServiceContainer } from '../../src/core/contracts/container';

import { createMockDependencies } from './testHelpers';

const ORIGIN = 'https://example.test';

const options = cookieJarOptionsFromEnvironment({
	APP_ENV: 'local',
	APP_KEY_PREFIX: 'shop',
	SESSION_SECRET: 's1',
});

const jar = (cookie = '', scope = '1', with_ = options) =>
	new CookieJar(new Request(ORIGIN, { headers: { cookie } }), with_, scope);

/** The `name=value` a browser sends back for what a response set. */
const pairs = (response: Response) =>
	response.headers
		.getSetCookie()
		.map((value) => value.split(';')[0])
		.join('; ');

const written = (name = 'cart', value = 'a; b=ü', settings = {}) => {
	const cookies = jar();

	cookies.set(name, value, settings);

	return pairs(cookies.apply(new Response()));
};

afterEach(() => {
	setSystemTime();
});

describe('a signed cookie', () => {
	test('is read back by this application, in this workspace, under its own name', () => {
		const cookie = written();

		expect(cookie).toStartWith('shop_c_cart=c1.0.');
		expect(jar(cookie).get('cart')).toBe('a; b=ü');
	});

	test.each([
		['a changed value', (cookie: string) => cookie.replace('c1.0.', 'c1.0.A'), '1', options],
		['a plain value', () => 'shop_c_cart=a', '1', options],
		['another workspace', (cookie: string) => cookie, '2', options],
		[
			'another application’s key',
			(cookie: string) => cookie,
			'1',
			cookieJarOptionsFromEnvironment({
				APP_ENV: 'local',
				APP_KEY_PREFIX: 'shop',
				SESSION_SECRET: 's2',
			}),
		],
		[
			'the value of an application with another prefix and the same secret',
			(cookie: string) => cookie.replace('shop_c_', 'bank_c_'),
			'1',
			cookieJarOptionsFromEnvironment({
				APP_ENV: 'local',
				APP_KEY_PREFIX: 'bank',
				SESSION_SECRET: 's1',
			}),
		],
		[
			'another cookie’s value',
			() => written('wishlist').replace('shop_c_wishlist', 'shop_c_cart'),
			'1',
			options,
		],
	])('reads as absent with %s', (_name, change, scope, with_) => {
		expect(jar(change(written()), scope, with_).get('cart')).toBeUndefined();
	});

	test('reads as absent once maxAge has passed', () => {
		setSystemTime(new Date('2030-01-01T00:00:00Z'));
		const cookie = written('cart', '1', { maxAge: 60 });

		setSystemTime(new Date('2030-01-01T00:00:59Z'));
		expect(jar(cookie).get('cart')).toBe('1');

		setSystemTime(new Date('2030-01-01T00:01:00Z'));
		expect(jar(cookie).get('cart')).toBeUndefined();
	});

	test('is not offered in production without a secret', () => {
		const cookies = jar('', '1', cookieJarOptionsFromEnvironment({ APP_ENV: 'production' }));

		expect(() => cookies.set('cart', '1')).toThrow('SESSION_SECRET');
		cookies.set('theme', 'dark', { signed: false });
		expect(cookies.get('theme', { signed: false })).toBe('dark');
	});
});

test('a cookie is HttpOnly and Lax, Secure and host-bound in production', () => {
	const cookies = jar(
		'',
		'1',
		cookieJarOptionsFromEnvironment({ APP_ENV: 'production', SESSION_SECRET: 's1' }),
	);

	cookies.set('cart', '1', { maxAge: 5 });
	cookies.set('theme', 'dark', { signed: false, httpOnly: false, sameSite: 'strict' });
	cookies.delete('old');

	const [cart, theme, old] = cookies.apply(new Response()).headers.getSetCookie();

	expect(cart).toStartWith('__Host-strata_c_cart=');
	expect(cart).toEndWith('; Path=/; HttpOnly; SameSite=Lax; Max-Age=5; Secure');
	expect(theme).toBe('__Host-strata_c_theme=dark; Path=/; SameSite=Strict; Secure');
	expect(old).toBe('__Host-strata_c_old=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure');
});

test('what was written is what the same request reads', () => {
	const cookies = jar(written());

	cookies.set('cart', '2');
	expect(cookies.get('cart')).toBe('2');
	expect(cookies.get('cart', { signed: false })).toBeUndefined();
	cookies.delete('cart');
	expect(cookies.get('cart')).toBeUndefined();
});

test.each(['shop_session', 'shop_flash', '__Host-x', '', 'a b', 'a;b', 'x'.repeat(65)])(
	'the name %j is refused',
	(name) => {
		expect(() => jar().set(name, '1')).toThrow('not usable');
		expect(() => jar().get(name)).toThrow('not usable');
		expect(() => jar().delete(name)).toThrow('not usable');
	},
);

test.each([4095, 4096, 4097])('a Set-Cookie of %i bytes is kept up to 4096', (size) => {
	const cookies = jar();

	const around = 'shop_c_cart=; Path=/; HttpOnly; SameSite=Lax'.length;

	const set = () => cookies.set('cart', 'x'.repeat(size - around), { signed: false });

	if (size > 4096) {
		expect(set).toThrow(RangeError);
		expect(cookies.apply(new Response()).headers.getSetCookie()).toEqual([]);

		return;
	}

	set();
	expect(cookies.apply(new Response()).headers.getSetCookie()[0]?.length).toBe(size);
});

test('what a browser would not keep is refused', () => {
	expect(() => jar().set('cart', 'x'.repeat(4000))).toThrow(RangeError);
	expect(() => jar().set('cart', 1 as never)).toThrow('takes a string');
	expect(() => jar().set('cart', '1', { maxAge: 0 })).toThrow('maxAge');

	const cookies = jar();

	cookies.apply(new Response());
	expect(() => cookies.set('cart', '1')).toThrow('after the response');
});

test('only a response that carries or asked for a cookie is kept from shared caches', () => {
	const shared = { headers: { 'cache-control': 'public, max-age=60' } };

	expect(jar(written()).apply(new Response('', shared)).headers.get('cache-control')).toBe(
		'public, max-age=60',
	);

	// What a visitor without the cookie is shown is not what one with it is.
	const absent = jar();

	expect(absent.get('cart')).toBeUndefined();
	expect(absent.apply(new Response('', shared)).headers.get('cache-control')).toBe(
		'private, no-store',
	);

	const read = jar(written());

	read.get('cart');
	expect(read.apply(new Response('', shared)).headers.get('cache-control')).toBe(
		'private, no-store',
	);

	const own = jar();

	own.set('cart', '1');
	expect(
		own
			.apply(new Response('', { headers: { 'cache-control': 'private, max-age=5' } }))
			.headers.get('cache-control'),
	).toBe('private, max-age=5');
});

describe('cookies of a handler', () => {
	const routes = () =>
		defineRoutes({
			show: get('/cart', ({ cookies }) => new Response(cookies.get('cart') ?? 'empty')),
			add: post('/cart', ({ cookies }) => {
				cookies.set('cart', 'tea', { maxAge: 60 });

				return redirect('/cart', { flash: 'Added.' });
			}),
			stream: get('/stream', ({ cookies }) => {
				cookies.set('seen', '1');

				return new Response(new Blob(['a']).stream(), {
					headers: { 'cache-control': 'public, max-age=60' },
				});
			}),
		});

	const pages = () =>
		createMockDependencies(new ServiceContainer(), undefined, undefined, undefined, {
			flash: flashSessionOptionsFromEnvironment(process.env),
			features: {
				emailVerificationRequired: false,
				viewsEnabled: true,
				publicReadsEnabled: false,
				etagEnabled: true,
			},
		});

	const handler = () =>
		createInProcessHandler({
			routes: buildModuleRoutes(pages(), {
				surfaces: ['web'],
				modules: [{ name: 'application', webRoutes: routes() }],
			}),
			environment: { FRONTEND_MODE: 'react' },
		});

	const csrf = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

	test('are set on a redirect, kept with its flash, and read by the next request', async () => {
		const handle = handler();

		const added = await handle(
			new Request(`${ORIGIN}/cart`, {
				method: 'POST',
				headers: {
					origin: ORIGIN,
					cookie: csrf.cookie.split(';')[0] ?? '',
					'x-csrf-token': csrf.token,
				},
			}),
		);

		expect(added.status).toBe(303);
		expect(added.headers.get('cache-control')).toBe('private, no-store');
		expect(added.headers.getSetCookie().join()).toContain('flash');

		const shown = await handle(
			new Request(`${ORIGIN}/cart`, { headers: { cookie: pairs(added) } }),
		);

		expect(await shown.text()).toBe('tea');
		expect(shown.headers.get('cache-control')).toBe('private, no-store');
	});

	test('are set on a stream, which no shared cache may then keep', async () => {
		const response = await handler()(new Request(`${ORIGIN}/stream`));

		expect(response.headers.getSetCookie().join()).toContain('strata_c_seen=');
		expect(response.headers.get('cache-control')).toBe('private, no-store');
		expect(await response.text()).toBe('a');
	});

	test('are dropped when the handler throws', async () => {
		const handle = createInProcessHandler({
			environment: {},
			routes: buildModuleRoutes(createMockDependencies(new ServiceContainer()), {
				surfaces: ['api'],
				modules: [
					{
						name: 'application',
						routes: defineRoutes({
							fail: get('/fail', ({ cookies }) => {
								cookies.set('cart', 'tea');

								throw new ValidationError('Closed.');
							}),
						}),
					},
				],
			}),
		});

		const response = await handle(new Request(`${ORIGIN}/api/v1/fail`));

		expect(response.status).toBe(422);
		expect(response.headers.getSetCookie().join()).not.toContain('strata_c_cart');
	});

	test('need the application’s cookie configuration', async () => {
		const handle = createInProcessHandler({
			environment: {},
			routes: buildModuleRoutes(
				createMockDependencies(new ServiceContainer(), undefined, undefined, undefined, {
					cookies: undefined,
				}),
				{
					surfaces: ['api'],
					modules: [
						{
							name: 'application',
							routes: defineRoutes({
								read: get('/read', ({ cookies }) => [cookies.get('cart')]),
							}),
						},
					],
				},
			),
		});

		expect((await handle(new Request(`${ORIGIN}/api/v1/read`))).status).toBe(500);
	});

	test('are not offered to a cached route', async () => {
		const handle = createInProcessHandler({
			environment: {},
			routes: buildModuleRoutes(createMockDependencies(new ServiceContainer()), {
				surfaces: ['api'],
				modules: [
					{
						name: 'application',
						routes: defineRoutes({
							list: get('/list', ({ cookies }) => [cookies.get('cart')], {
								cache: {},
							}),
						}),
					},
				],
			}),
		});

		const response = await handle(new Request(`${ORIGIN}/api/v1/list`));

		expect(response.status).toBe(500);
	});
});
