/** The language of a request, decided at its entry, through both transports. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { installLanguages } from '#bootstrap/language';
import { ownedHttpRoute } from '#bootstrap/ownedHttpRoute';
import { writeRouteRecord } from '#bootstrap/routeRecord';
import { createInProcessHandler, createWebServer } from '#bootstrap/web/server';
import { createSecurityHeadersMiddleware } from '#core/http/securityHeadersMiddleware';
import { language, setLanguages, t } from '#core/language/language';
import { Logger } from '#core/logging/logger';

import { record } from '../helpers/routeRules';

const environment = { APP_ENV: 'test', APP_DEBUG: 'false', MAX_REQUEST_BODY_BYTES: '8' };

const renderJsonError = () => ({ language: language() });

/** Both German and Czech requests are inside their handlers before either reads its text. */
let arrived = 0;

const meeting = Promise.withResolvers<void>();

let inProcess: ReturnType<typeof createInProcessHandler>;

/** As the kernel records a SCIM route, which the transport reads. */
function scimRoute<Handler extends (...args: never) => unknown>(handler: Handler): Handler {
	writeRouteRecord(handler, record({ audience: 'scim' }));

	return handler;
}

const routes = {
	'/home': { GET: () => new Response(t('Home')) },
	'/meet': {
		GET: async () => {
			if (++arrived % 2 === 0) {
				meeting.resolve();
			}

			await meeting.promise;

			return new Response(t('Home'));
		},
	},
	'/post': { POST: async (request: Request) => new Response(await request.text()) },
	'/outer': {
		GET: async () => {
			const inner = await inProcess(
				new Request('http://test.local/home', { headers: { 'accept-language': 'cs' } }),
			);

			return new Response(`${await inner.text()} ${t('Home')}`);
		},
	},
	'/scim': {
		GET: scimRoute(
			ownedHttpRoute(
				async () => new Response('unused'),
				async () => new Response(language()),
			),
		),
	},
};

const logger = new Logger('quiet', { level: 'error', sink: { write: () => {} } });

beforeAll(() => {
	installLanguages({
		files: [
			{ tag: 'de', messages: { Home: 'Start' } },
			{ tag: 'cs', messages: { Home: 'Domů' } },
		],
		setting: undefined,
		cookies: { prefix: 'app', production: false },
		logger,
	});
});

afterAll(() => setLanguages());

const german = { 'accept-language': 'de-AT' };

describe.each(['createInProcessHandler', 'createWebServer'])('%s', (transport) => {
	let send: (path: string, init?: RequestInit) => Promise<Response>;

	let close: () => Promise<unknown>;

	beforeAll(() => {
		if (transport === 'createWebServer') {
			const server = createWebServer({
				routes,
				env: environment,
				port: 0,
				logger,
				renderJsonError,
				native: { hostname: '127.0.0.1' },
			});

			inProcess = createInProcessHandler({ routes, environment });
			send = (path, init) => fetch(new URL(path, server.url), init);
			close = () => server.stop(true);
		} else {
			inProcess = createInProcessHandler({ routes, environment, renderJsonError });
			send = (path, init) => inProcess(new Request(`http://test.local${path}`, init));
			close = () => inProcess.drain();
		}
	});

	afterAll(() => close());

	test('a handler speaks the request language', async () => {
		expect(await (await send('/home', { headers: german })).text()).toBe('Start');
		expect(await (await send('/home')).text()).toBe('Home');
	});

	test('two requests at once keep their own language', async () => {
		const answers = await Promise.all(
			['de', 'cs'].map(async (tag) =>
				(await send('/meet', { headers: { 'accept-language': tag } })).text(),
			),
		);

		expect(answers).toEqual(['Start', 'Domů']);
	});

	test.each([
		[404, '/missing', {}],
		[405, '/home', { method: 'DELETE' }],
		[413, '/post', { method: 'POST', body: 'more than eight bytes' }],
	])('the %i before any handler is in it too', async (status, path, init) => {
		const response = await send(path, {
			...init,
			headers: { ...german, accept: 'application/json' },
		});

		expect(response.status).toBe(status);
		expect(await response.json()).toEqual({ language: 'de' });
	});

	test('a request dispatched inside another decides for itself', async () => {
		expect(await (await send('/outer', { headers: german })).text()).toBe('Domů Start');
	});

	test('a SCIM request is English', async () => {
		expect(await (await send('/scim', { headers: german })).text()).toBe('en');
	});
});

test('a text answer varies by the language header, a file of the public folder does not', async () => {
	const publicDir = await mkdtemp(join(tmpdir(), 'strata-language-'));

	await Bun.write(join(publicDir, 'assets/logo.svg'), '<svg/>');
	await Bun.write(join(publicDir, 'robots.txt'), 'User-agent: *');

	const secured = createSecurityHeadersMiddleware();

	const server = createWebServer({
		routes,
		env: environment,
		port: 0,
		logger,
		publicDir,
		respond: (request, handler) => secured(request, async () => handler()),
		native: { hostname: '127.0.0.1' },
	});

	try {
		const vary = async (path: string) =>
			(await fetch(new URL(path, server.url), { headers: german })).headers.get('vary') ?? '';

		expect(await vary('/missing')).toContain('Accept-Language');
		expect(await vary('/assets/logo.svg')).not.toContain('Accept-Language');
		expect(await vary('/robots.txt')).not.toContain('Accept-Language');
	} finally {
		await server.stop(true);
		await rm(publicDir, { recursive: true, force: true });
	}
});
