import { afterEach, expect, test } from 'bun:test';

import { createApplication } from '#core/runtime/application';

import { createHttpAssembly } from '../../src/bootstrap/application/http';
import { HEALTH_PROBES_TOKEN } from '../../src/bootstrap/health';
import { resolveHttpResponsePolicy } from '../../src/bootstrap/httpResponsePolicy';
import { PAGE_ASSETS_TOKEN } from '../../src/bootstrap/viewProvider';
import { createWebServer } from '../../src/bootstrap/web/server';
import { ServiceContainer } from '../../src/core/contracts/container';

import { createMockDependencies } from './testHelpers';

const stops: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const stop of stops.splice(0).reverse()) {
		await stop();
	}
});

function preflight(origin: string, headers = 'authorization') {
	return {
		method: 'OPTIONS',
		headers: {
			origin,
			'access-control-request-method': 'POST',
			'access-control-request-headers': headers,
		},
	};
}

/** An environment that records every setting read from it. */
function recordingEnvironment(values: Record<string, string>) {
	const reads: string[] = [];

	const env = new Proxy(values, {
		get(target, key, receiver) {
			if (typeof key === 'string') {
				reads.push(key);
			}

			return Reflect.get(target, key, receiver);
		},
	});

	return { env, reads };
}

test('boot resolves the response policy once; opening the server reads no setting again', async () => {
	const { env, reads } = recordingEnvironment({
		APP_ENV: 'test',
		CORS_ALLOWED_ORIGINS: 'https://client.example',
		CORS_ADDITIONAL_ALLOWED_HEADERS: 'Idempotency-Key',
	});

	const responsePolicy = resolveHttpResponsePolicy(env);

	const http = createHttpAssembly({
		env,
		config: { port: 0, hostname: '127.0.0.1' } as never,
		production: false,
		root: '/nonexistent-strata-root',
		logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
		responsePolicy,
		serverOptions: undefined,
		buildRoutes: () => [],
	});

	const app = createApplication({ providers: [], transports: [http.transport] });

	reads.length = 0;
	await app.start();
	stops.push(async () => {
		await app.stop();
	});
	expect(http.server).toBeDefined();
	expect(reads).toEqual([]);
});

test('without a policy or an environment the server uses framework defaults, never the live process', async () => {
	const previous = process.env.CORS_ALLOWED_ORIGINS;

	process.env.CORS_ALLOWED_ORIGINS = 'https://ambient.example';
	stops.push(() => {
		if (previous === undefined) {
			delete process.env.CORS_ALLOWED_ORIGINS;
		} else {
			process.env.CORS_ALLOWED_ORIGINS = previous;
		}
	});

	const server = createWebServer({
		port: 0,
		native: { hostname: '127.0.0.1' },
		routes: { '/read': () => new Response('read') },
	});

	stops.push(() => server.stop(true));
	const url = `http://127.0.0.1:${server.port}/read`;

	const ambient = await fetch(url, preflight('https://ambient.example'));

	expect(ambient.headers.get('access-control-allow-origin')).toBeNull();
	const fallback = await fetch(url, preflight('http://localhost:3000'));

	expect(fallback.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
});

test('a supplied policy is the only source: an environment passed alongside is not consulted', async () => {
	const responsePolicy = resolveHttpResponsePolicy({
		APP_ENV: 'test',
		CORS_ALLOWED_ORIGINS: 'https://policy.example',
		CORS_ADDITIONAL_ALLOWED_HEADERS: 'X-Policy',
	});

	const { env, reads } = recordingEnvironment({
		CORS_ALLOWED_ORIGINS: 'https://env.example',
		CORS_ADDITIONAL_ALLOWED_HEADERS: 'X-Env',
	});

	const server = createWebServer({
		port: 0,
		env,
		responsePolicy,
		native: { hostname: '127.0.0.1' },
		routes: { '/read': () => new Response('read') },
	});

	stops.push(() => server.stop(true));
	const url = `http://127.0.0.1:${server.port}/read`;

	const allowed = await fetch(url, preflight('https://policy.example', 'x-policy'));

	expect(allowed.headers.get('access-control-allow-origin')).toBe('https://policy.example');
	const headers = allowed.headers.get('access-control-allow-headers') ?? '';

	expect(headers.split(/,\s*/).filter((name) => name === 'X-Policy')).toEqual(['X-Policy']);
	expect(headers).not.toContain('X-Env');
	const other = await fetch(url, preflight('https://env.example'));

	expect(other.headers.get('access-control-allow-origin')).toBeNull();
	expect(reads).toEqual([]);
});

test('a malformed supplied policy is rejected before the server listens', () => {
	const policy = resolveHttpResponsePolicy({});

	for (const cors of [
		{ additionalAllowedHeaders: ['*'] },
		{ allowedOrigins: 'https://a.example' },
	]) {
		expect(() =>
			createWebServer({ port: 0, responsePolicy: { ...policy, cors: cors as never } }),
		).toThrow(TypeError);
	}
});

test("a page's script carries the document response policy", async () => {
	const http = createHttpAssembly({
		env: { APP_ENV: 'test' },
		config: { port: 0, hostname: '127.0.0.1' } as never,
		production: false,
		root: '/nonexistent-strata-root',
		logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
		responsePolicy: resolveHttpResponsePolicy({ APP_ENV: 'test' }),
		serverOptions: undefined,
		buildRoutes: () => [],
	});

	const container = new ServiceContainer();

	container.set(PAGE_ASSETS_TOKEN, () => new Response('script'));
	container.set(HEALTH_PROBES_TOKEN, {} as never);
	await http.assemble(createMockDependencies(container), {} as never);
	const route = http.routes['/_strata/pages/:file'] as {
		GET(request: Request): Promise<Response>;
	};

	const response = await route.GET(new Request('http://app.test/_strata/pages/show.js'));

	expect(await response.text()).toBe('script');
	expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
});

test('a handler without a declared route still runs inside a request of the kernel', async () => {
	const http = createHttpAssembly({
		env: { APP_ENV: 'test' },
		config: { port: 0, hostname: '127.0.0.1' } as never,
		production: false,
		root: '/nonexistent-strata-root',
		logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
		responsePolicy: resolveHttpResponsePolicy({ APP_ENV: 'test' }),
		serverOptions: undefined,
		buildRoutes: () => [
			{
				name: 'undeclared',
				routes: {
					'/undeclared': (_request: Request, _server: unknown, ports?: object) =>
						Response.json(Object.keys(ports ?? {})),
				},
			},
		],
	});

	const container = new ServiceContainer();

	container.set(HEALTH_PROBES_TOKEN, {} as never);
	await http.assemble(createMockDependencies(container), {} as never);
	const app = createApplication({ providers: [], transports: [http.transport] });

	await app.start();
	stops.push(async () => {
		await app.stop();
	});

	const response = await fetch(`http://127.0.0.1:${http.server?.port}/undeclared`);

	expect(await response.json()).toContain('database');
});
