import { expect, test } from 'bun:test';

import { buildApplicationRoutes } from '../../src/bootstrap/application/http';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { compileRoutes } from '../../src/bootstrap/routeCompiler';
import { defineRoutes, get } from '../../src/bootstrap/routes';
import { testEnvironment } from '../../src/bootstrap/testDatabase';
import { ServiceContainer } from '../../src/core/contracts/container';

import { createMockDependencies } from './testHelpers';

test('guard selection is immutable and drives every credential flag', () => {
	const guards: ('api' | 'session')[] = ['api', 'session'];

	const auth = defineAuth({ guards, oidc: true });

	guards.pop();
	expect(auth).toEqual({
		guards: ['api', 'session'],
		oidc: true,
		cookie: true,
		token: true,
	});
	expect(Object.isFrozen(auth.guards)).toBe(true);
	expect(() => defineAuth({ guards: [] })).toThrow('a guard in "guards"');
	expect(() => defineAuth({ guards: ['api', 'api'] })).toThrow('distinct');
	// @ts-expect-error An unsupported guard must fail at runtime for JavaScript consumers too.
	expect(() => defineAuth({ guards: ['other'] })).toThrow('distinct');
});

test('app and module routes share API prefixes while only React apps mount browser routes', () => {
	const handler = () => new Response('ok');

	const modules = [
		{ name: 'shop', routes: defineRoutes({ shop: get('/shop', handler) }) },
		{
			name: 'application',
			routes: defineRoutes({ item: get('/item', handler) }),
			webRoutes: defineRoutes({ home: get('/home', handler) }),
		},
	];

	for (const frontend of ['api', 'react'] as const) {
		const dependencies = createMockDependencies(new ServiceContainer());

		const map = compileRoutes(
			buildApplicationRoutes(dependencies, modules, {
				kernel: createHttpKernel(dependencies),
				frontend,
			}),
		);

		expect(Object.keys(map).some((path) => path.endsWith('/item'))).toBe(true);
		expect(Object.keys(map).some((path) => path.endsWith('/shop'))).toBe(true);
		expect(Object.hasOwn(map, '/home')).toBe(frontend === 'react');
	}
});

test('test setup never falls back to deployment databases or Redis', () => {
	const input = {
		DATABASE_URL: 'postgres://app@localhost/live',
		APP_DATABASE_URL: 'postgres://app@localhost/live',
		OPERATIONS_DATABASE_URL: 'postgres://app@localhost/live',
		MIGRATION_DATABASE_URL: 'postgres://app@localhost/live',
		REDIS_URL: 'live',
		AUTH_DEV_HEADERS: 'true',
		NODE_ENV: 'production',
	};

	expect(testEnvironment(input, {})).toBeUndefined();
	const fixture = { ...input, TEST_DATABASE_URL: ' postgres://app@localhost/test ' };

	expect(testEnvironment(fixture, { workspaces: true })).toBeUndefined();
	const environment = testEnvironment(
		{ ...fixture, TEST_OPERATIONS_DATABASE_URL: ' postgres://ops@localhost/test ' },
		{ workspaces: true },
	);

	expect(environment).toMatchObject({
		APP_DATABASE_URL: 'postgres://app@localhost/test',
		DATABASE_URL: 'postgres://app@localhost/test',
		NODE_ENV: 'test',
		OPERATIONS_DATABASE_URL: 'postgres://ops@localhost/test',
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		MAIL_DRIVER: 'log',
		REDIS_URL: '',
		AUTH_DEV_HEADERS: 'false',
	});
	expect(environment?.MIGRATION_DATABASE_URL).toBeUndefined();
	const settings = { ...fixture, TEST_OPERATIONS_DATABASE_URL: 'postgres://ops@localhost/test' };

	for (const none of [undefined, false]) {
		expect(
			testEnvironment(settings, { workspaces: none })?.OPERATIONS_DATABASE_URL,
		).toBeUndefined();
	}
});

test('test connections cannot point at a live database under a different role', () => {
	const input = {
		DATABASE_URL: 'postgres://app@localhost/shop',
		TEST_DATABASE_URL: 'postgresql://test@LOCALHOST:5432/sh%6Fp',
	};

	expect(() => testEnvironment(input, {})).toThrow('separate from DATABASE_URL');

	for (const host of ['127.0.0.1', 'localhost.', '[::1]', '[::ffff:127.0.0.1]']) {
		expect(() =>
			testEnvironment({ ...input, TEST_DATABASE_URL: `postgres://test@${host}/shop` }, {}),
		).toThrow('separate from DATABASE_URL');
	}

	expect(() =>
		testEnvironment(
			{
				TEST_DATABASE_URL: 'postgres://test@localhost/shop_test',
				TEST_OPERATIONS_DATABASE_URL: input.DATABASE_URL,
			},
			{ workspaces: true },
		),
	).toThrow('same test database');
	expect(() =>
		testEnvironment(
			{
				...input,
				TEST_DATABASE_URL: 'postgres://test@localhost/test',
				TEST_MIGRATION_DATABASE_URL: input.DATABASE_URL,
			},
			{},
		),
	).toThrow('Check TEST_MIGRATION_DATABASE_URL');
});

test('a different server can host a dedicated database of the same name', () => {
	const fixture = {
		DATABASE_URL: 'postgres://app@primary.example/shop',
		TEST_DATABASE_URL: 'postgres://test@testing.example/shop',
	};

	expect(testEnvironment(fixture, {})?.DATABASE_URL).toBe(fixture.TEST_DATABASE_URL);
	expect(() =>
		testEnvironment(
			{ ...fixture, TEST_DATABASE_URL: 'postgres://test@PRIMARY.example.:5432/shop' },
			{},
		),
	).toThrow('separate from DATABASE_URL');
});
