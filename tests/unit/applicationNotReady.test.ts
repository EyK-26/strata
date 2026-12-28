import { afterEach, describe, expect, test } from 'bun:test';
import { connect } from 'node:net';

import { runWithRequestMeta } from '../../src/core/http/requestMetaContext';
import { errorResponse, withErrorHandling } from '../../src/core/http/response';
import { LifecycleCoordinator } from '../../src/core/lifecycle/gracefulShutdown';
import { createApplication } from '../../src/core/runtime/application';
import { serveUnder } from '../helpers/openServer';

const meta = { ipAddress: null, userAgent: null };

const logger = { debug() {}, info() {}, warn() {}, error() {} };

const stops: (() => unknown)[] = [];

afterEach(async () => {
	for (const stop of stops.splice(0).reverse()) {
		await stop();
	}
});

function application() {
	const made = createApplication({
		config: { application: { url: 'http://localhost', production: true } },
		logger,
		providers: [],
		transports: [],
	});

	stops.push(() => made.stop());

	return made;
}

function expectUnavailable(response: Response) {
	expect(response.status).toBe(503);
	expect(response.headers.get('retry-after')).toBe('1');
	expect(response.headers.get('cache-control')).toBe('no-store');
}

const body = { error: 'Service Unavailable', code: 'service_unavailable' };

describe('a request the application cannot take yet or any more', () => {
	test('is unavailable while the application starts and after it stopped', async () => {
		const app = application();

		const handle = withErrorHandling(async (_request: Request) =>
			Response.json(await app.run(() => 'ran')),
		);

		const request = new Request('http://localhost/api');

		for (const reach of [() => {}, () => void app.start(), () => app.stop()]) {
			await reach();
			const response = await handle(request);

			expectUnavailable(response);
			expect(await response.json()).toEqual(body);
		}
	});

	test('says so to pages and to SCIM clients too', async () => {
		const failure = await application()
			.run(() => 'ran')
			.catch((error: unknown) => error);

		const request = new Request('http://localhost/page', { headers: { accept: 'text/html' } });

		const page = await runWithRequestMeta(
			{ ...meta, request, viewsEnabled: true, developmentErrors: { root: process.cwd() } },
			() => withErrorHandling(async (_request: Request) => Promise.reject(failure))(request),
		);

		expectUnavailable(page);
		expect(page.headers.get('content-type')).toContain('text/html');

		const scim = runWithRequestMeta({ ...meta, request, scim: true }, () => errorResponse(failure));

		expect(scim.status).toBe(503);
		expect(scim.headers.get('retry-after')).toBe('1');
	});

	test('a draining server finishes a kept-alive request and closes its connection', async () => {
		const app = application();

		await app.start();
		const lifecycle = new LifecycleCoordinator();

		const entered = Promise.withResolvers<void>();

		const release = Promise.withResolvers<void>();

		lifecycle.register('application', async () => void (await app.stop()), 'stop');
		const server = serveUnder(lifecycle, {
			port: 0,
			env: { FRONTEND_MODE: 'api' },
			logger,
			routes: {
				'/*': withErrorHandling(async (request: Request) => {
					if (new URL(request.url).pathname === '/slow') {
						entered.resolve();
						await release.promise;
					}

					return new Response(await app.run(() => 'ran'));
				}),
			},
		});

		stops.push(() => server.stop(true));
		const socket = connect(server.port ?? 0, '127.0.0.1');

		const ended = new Promise((resolve) => socket.once('end', resolve));

		let read = '';

		socket.on('data', (data) => {
			read += data;
		});
		stops.push(() => socket.destroy());
		socket.write('GET / HTTP/1.1\r\nhost: localhost\r\n\r\n');
		while (!read.endsWith('ran')) {
			await Bun.sleep(5);
		}

		expect(read).not.toContain('Connection: close');
		read = '';
		socket.write('GET /slow HTTP/1.1\r\nhost: localhost\r\n\r\n');
		await entered.promise;
		const shutdown = lifecycle.shutdown('SIGNAL');

		while (app.state.phase === 'ready') {
			await Bun.sleep(5);
		}

		release.resolve();
		await ended;
		await shutdown;
		expect(read).toStartWith('HTTP/1.1 503');
		expect(read).toContain('Connection: close');
		expect(read.toLowerCase()).toContain('retry-after: 1');
		expect(read).toEndWith(JSON.stringify(body));
	});
});
