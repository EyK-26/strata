import { expect, spyOn, test } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

import { createLayoutData } from '#bootstrap/layoutData';
import { createInProcessHandler } from '#bootstrap/web/server';
import { strictApiContentSecurityPolicy } from '#core/http/contentSecurityPolicy';
import { csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import { flashSessionOptionsFromEnvironment } from '#core/http/flashSession';
import {
	currentRequestMeta,
	type RequestMeta,
	requestMetaContext,
	runWithRequestMeta,
} from '#core/http/requestMetaContext';
import { createSecurityHeadersMiddleware } from '#core/http/securityHeadersMiddleware';
import { redisThrottleKey } from '#core/http/throttleMiddleware';
import { fieldTexts, setLanguages, t, visitorText, withLanguage } from '#core/language/language';
import { appLogger, Logger } from '#core/logging/logger';
import { createRequestLoggingMiddleware } from '#core/logging/requestLoggingMiddleware';
import { PrometheusRegistry } from '#core/metrics/prometheus';

test('plain JSON applies the production template without issuing an HTML nonce or sharing response state', async () => {
	const secure = createSecurityHeadersMiddleware(
		{ production: true, frontendMode: 'api' },
		(request, headers) => {
			headers.set('x-test', request.url);
		},
	);

	const random = spyOn(crypto, 'getRandomValues');

	try {
		const replies = await Promise.all(
			['one', 'two'].map(async (name) => {
				const request = new Request('https://example.test/' + name);

				const source = Response.json({ name }, { status: 201 });

				const reply = await secure(request, async () => source);

				expect(source.headers.has('x-test')).toBe(false);
				expect(reply.status).toBe(201);
				expect(reply.headers.get('x-test')).toBe(request.url);
				expect(reply.headers.get('content-security-policy')).toBe(strictApiContentSecurityPolicy());
				expect(reply.headers.get('strict-transport-security')).toContain('includeSubDomains');
				expect(await reply.json()).toEqual({ name });

				return reply;
			}),
		);

		expect(random).not.toHaveBeenCalled();
		replies[0]?.headers.set('x-frame-options', 'custom');
		expect(replies[1]?.headers.get('x-frame-options')).toBe('DENY');
	} finally {
		random.mockRestore();
	}
});

test('each HTML request shares one lazy nonce across metadata copies, layout and policy', async () => {
	const secure = createSecurityHeadersMiddleware({ frontendMode: 'react' });

	const run = async () => {
		const req = new Request('https://example.test/');

		const reply = await secure(req, async () => {
			const original = currentRequestMeta();

			const nonce = currentRequestMeta().resolveCspNonce?.();

			expect(original.resolveCspNonce?.()).toBe(nonce);

			expect(nonce).toBeTruthy();
			const layout = await runWithRequestMeta({ ...original }, () =>
				createLayoutData(
					{
						csrf: csrfTokenOptionsFromEnvironment({ APP_ENV: 'test' }),
						flash: flashSessionOptionsFromEnvironment({ APP_ENV: 'test' }),
					},
					{},
				)(req),
			);

			expect(layout.cspNonce).toBe(nonce);

			return new Response(String(nonce), {
				headers: { 'content-type': 'TEXT/HTML;charset=utf-8' },
			});
		});

		const rendered = await reply.text();

		expect(reply.headers.get('content-security-policy')).toContain(`'nonce-` + rendered + `'`);

		return rendered;
	};

	const [a, b] = await Promise.all([run(), run()]);

	expect(a).not.toBe(b);
});

test('JSON with custom headers, multiple cookies or deferred cookie expiry preserves browser policy', async () => {
	const secure = createSecurityHeadersMiddleware();

	const req = new Request('https://example.test/');

	const custom = await secure(req, async () => {
		const res = Response.json({ ok: true });

		res.headers.set('ETag', '"version"');
		res.headers.append('Set-Cookie', 'a=1');
		res.headers.append('Set-Cookie', 'b=2');

		return res;
	});

	expect(custom.headers.get('etag')).toBe('"version"');
	expect(custom.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
	expect(custom.headers.get('cache-control')).toBe('private, no-store');
	const expired = await secure(req, async () => {
		const display = currentRequestMeta().presentation;

		if (!display) {
			throw Error('Missing presentation');
		}

		display.expiredSession = { name: 'session', expiredHeader: 'session=; Max-Age=0' };

		return Response.json({ ok: true });
	});

	expect(expired.headers.getSetCookie()).toEqual(['session=; Max-Age=0']);
	expect(expired.headers.get('cache-control')).toBe('private, no-store');
});

test('suppressed info claims the receipt without a snapshot and preserves error logging and custom writers', async () => {
	const req = new Request('https://example.test/');

	const lines: string[] = [];

	const writer = new Logger('quiet', {
		level: 'error',
		sink: {
			write(line) {
				lines.push(line);
			},
		},
	});

	const transport: NonNullable<RequestMeta['transport']> = {};

	const snapshot = spyOn(AsyncLocalStorage, 'snapshot');

	try {
		const quiet = createRequestLoggingMiddleware(writer);

		await runWithRequestMeta(
			{
				request: req,
				transport,
				ipAddress: null,
				userAgent: null,
				requestId: 'test-id',
				logCorrelation: {},
			},
			() =>
				quiet(req, async () => {
					appLogger.error('still visible');

					return Response.json({});
				}),
		);
		expect(snapshot).not.toHaveBeenCalled();
		expect(transport.log).toBeFunction();
		transport.log?.(200, 2);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain('still visible');
		const receipt: NonNullable<RequestMeta['transport']> = {};

		class Custom extends Logger {
			override info(message: string) {
				lines.push(message);
			}
		}

		const custom = createRequestLoggingMiddleware(new Custom('custom', { level: 'error' }));

		await runWithRequestMeta({ transport: receipt, ipAddress: null, userAgent: null }, () =>
			custom(req, () => custom(req, async () => Response.json({}))),
		);
		expect(snapshot).toHaveBeenCalledTimes(1);
		receipt.log?.(200, 3);
		expect(lines.at(-1)).toBe('HTTP request completed');
	} finally {
		snapshot.mockRestore();
	}
});

test('metrics reuse only a matching series and keep reset, overflow and escaping semantics', () => {
	const registry = new PrometheusRegistry(2);

	const labels = { method: 'GET', status: '200', path: '/report"\\' };

	registry.recordHttpRequest(labels, 1);
	registry.recordHttpRequest(labels, 2);
	registry.recordHttpRequest({ ...labels, status: '403' }, 3);
	registry.recordHttpRequest(labels, 4);
	registry.recordHttpRequest({ ...labels, method: 'PATCH' }, 5);
	registry.recordHttpRequest({ ...labels, path: '/other' }, 6);
	expect(registry.getHttpRequestSummary().byStatus).toEqual({ 200: 3, 403: 1, '000': 2 });
	expect(registry.renderMetrics()).toContain('path="/report\\"\\\\"');
	registry.resetForTests();
	registry.recordHttpRequest(labels, 1);
	expect(registry.getStorageStats().series).toBe(1);
	expect(registry.getHttpRequestSummary().totalRequests).toBe(1);
});

test('native throttle digests preserve the exact namespaced key across the upgrade', async () => {
	for (const method of ['GET', 'POST']) {
		for (const tenant of [null, 1, 2]) {
			const identity = 'user:41';

			const routeTemplate = '/api/über/:id';

			const request = new Request('https://example.test/api/ignored', { method });

			const digest = createHash('sha256')
				.update(JSON.stringify([tenant, method, routeTemplate, identity]))
				.digest('hex');

			const key = await runWithRequestMeta(
				{ ipAddress: null, userAgent: null, routeTemplate },
				() => redisThrottleKey(request, 'api', identity, tenant, 'store'),
			);

			expect(key).toBe(`store:api:` + digest);
		}
	}
});

test('plain and custom JSON responses agree on status, policy headers and content', async () => {
	const secure = createSecurityHeadersMiddleware({ production: true, frontendMode: 'api' });

	const send = (custom: boolean) =>
		secure(new Request('https://example.test/items'), async () =>
			Response.json(
				{ name: '🎒' },
				{ status: 201, headers: custom ? { 'x-item': 'bag' } : undefined },
			),
		);

	const [plain, custom] = await Promise.all([send(false), send(true)]);

	expect(custom.headers.get('x-item')).toBe('bag');
	expect(plain.headers.has('x-item')).toBe(false);
	for (const key of [
		'content-security-policy',
		'strict-transport-security',
		'x-frame-options',
		'x-content-type-options',
		'content-type',
	]) {
		expect(plain.headers.get(key)).toBeTruthy();
		expect(plain.headers.get(key)).toEqual(custom.headers.get(key));
	}

	expect(plain.status).toBe(201);
	expect(custom.status).toBe(plain.status);
	expect(await plain.text()).toEqual(await custom.text());
});

test('languages cost a request no context of its own, and nothing without files', async () => {
	setLanguages();
	const handle = createInProcessHandler({
		routes: { '/home': { GET: () => new Response(visitorText(t('Home'))) } },
		environment: { APP_ENV: 'test' },
	});

	const run = spyOn(requestMetaContext, 'run');

	const read = spyOn(requestMetaContext, 'getStore');

	const contexts = async () => {
		run.mockClear();
		await (await handle(new Request('http://test.local/home'))).text();

		return run.mock.calls.length;
	};

	const logged = spyOn(appLogger, 'info').mockImplementation(() => {});

	try {
		const without = await contexts();

		read.mockClear();
		run.mockClear();
		t('Home');
		visitorText('Home');
		fieldTexts({ name: ['Home'] });
		withLanguage('de', () => {});
		expect(read).not.toHaveBeenCalled();
		expect(run).not.toHaveBeenCalled();

		const german = { tag: 'de', messages: {} };

		setLanguages({ files: [german], choose: () => german, vary: [] });
		expect(await contexts()).toBe(without);
	} finally {
		setLanguages();
		run.mockRestore();
		read.mockRestore();
		logged.mockRestore();
	}
});
