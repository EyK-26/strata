import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';

import { LOGGER_TOKEN } from '#core/contracts/serviceTokens';
import { currentRequestMeta, runWithRequestMeta } from '#core/http/requestMetaContext';
import {
	appLogger,
	BufferedLogSink,
	Logger,
	type LogSink,
	runWithLogger,
} from '#core/logging/logger';
import { createRequestLoggingMiddleware } from '#core/logging/requestLoggingMiddleware';
import { JobRegistry } from '#core/queue/jobRegistry';
import { createQueueWorkerTransport } from '#core/queue/queueWorkerTransport';
import { createApplication } from '#core/runtime/application';
import { runWithTraceContext } from '#core/tracing/traceContext';
import { runWithWorkspace } from '#core/workspace/workspaceContext';

import { composeApplication } from '../../src/bootstrap/application/compose';
import { loadApplicationConfig } from '../../src/bootstrap/application/config';
import { createApplicationLogging, openLogSink } from '../../src/bootstrap/application/logging';
import { deferred } from '../fixtures/applicationOwnershipSupport';
import { applicationServices } from '../helpers/applicationServices';
import { serve } from '../helpers/openServer';

function output() {
	const lines: string[] = [];

	const sink: LogSink = {
		write: (line) => {
			lines.push(line);
		},
	};

	return { sink, lines, entries: () => lines.map((line) => JSON.parse(line)) };
}

test('logger filters before serialization and writes authoritative context last', () => {
	const captured = output();

	const logger = new Logger('owned', { level: 'warn', sink: captured.sink });

	let reads = 0;

	const hostile = Object.defineProperty({}, 'value', {
		enumerable: true,
		get() {
			reads++;
			throw new Error('must not evaluate getters');
		},
	});

	logger.debug('filtered', hostile);
	logger.info('filtered', hostile);
	runWithRequestMeta(
		{
			ipAddress: 'private-client-address',
			userAgent: 'private-agent',
			requestId: 'owned-request',
			routeTemplate: '/accounts/:id',
		},
		() =>
			runWithTraceContext({ traceId: 'owned-trace', spanId: 'owned-span' }, () =>
				runWithWorkspace(
					{ id: 7, slug: 'private-name', metadata: { secret: 'private-value' } },
					() =>
						logger.warn('constant message', {
							level: 'debug',
							channel: 'forged',
							message: 'forged',
							timestamp: 'forged',
							requestId: 'forged',
							traceId: 'forged',
							spanId: 'forged',
							workspaceId: 99,
							route: '/private/123',
							count: 4,
							nested: hostile,
						}),
				),
			),
	);
	expect(reads).toBe(0);
	expect(captured.entries()).toEqual([
		{
			level: 'warn',
			channel: 'owned',
			message: 'constant message',
			timestamp: expect.any(String),
			requestId: 'owned-request',
			traceId: 'owned-trace',
			spanId: 'owned-span',
			workspaceId: 7,
			route: '/accounts/:id',
			count: 4,
			nested: {},
		},
	]);
	expect(captured.lines.join('')).not.toContain('private');
	expect(() => Reflect.construct(Logger, ['app', { level: 'unknown' }])).toThrow('log level');
});

test('production errors, causes, nested secrets and opaque objects remain safe and bounded', () => {
	const captured = output();

	const logger = new Logger('production', { sink: captured.sink });

	const error = Object.assign(new Error('database password=hunter2'), { code: '23505' });

	Object.defineProperty(error, 'cause', { value: 'never-output-this-cause' });
	const circular: Record<string, unknown> = {};

	circular.self = circular;
	logger.error('Operation failed', {
		error,
		password: 'never-output-this-password',
		nested: { accessToken: 'never-output-this-token' },
		stack: 'never-output-this-stack',
		request: new Request('https://private.example/?token=secret'),
		circular,
		big: 9007199254740993n,
		list: Array(100).fill('item'),
		message: 'spoofed',
	});
	const line = captured.lines[0] ?? '';

	expect(line).not.toContain('hunter2');
	expect(line).not.toContain('never-output');
	expect(line).not.toContain('private.example');
	expect(captured.entries()[0]).toMatchObject({
		error: { name: 'Error', code: '23505', message: '[redacted]', cause: '[redacted]' },
		password: '[redacted]',
		nested: { accessToken: '[redacted]' },
		circular: { self: '[circular]' },
		big: '9007199254740993',
	});
	expect(captured.entries()[0].list).toHaveLength(32);
	const huge = Object.fromEntries(
		Array.from({ length: 32 }, (_, i) => [String(i), 'x'.repeat(4096)]),
	);

	logger.info('bounded entry', huge);
	expect(Buffer.byteLength(captured.lines[1] ?? '')).toBeLessThanOrEqual(16_384);
	expect(captured.entries()[1].truncated).toBe(true);
});

test('development errors preserve bounded actionable text while redacting common credentials', () => {
	const captured = output();

	new Logger('development', { sink: captured.sink, errorDetails: true }).error('failed', {
		error: new Error('connect postgres://user:password@localhost/db password=hidden Bearer opaque'),
	});
	const entry = captured.entries()[0];

	expect(entry.error.message).toContain('connect postgres://[redacted]@localhost/db');
	expect(entry.error.stack).toContain('Error: connect');
	expect(JSON.stringify(entry)).not.toContain('hidden');
	expect(JSON.stringify(entry)).not.toContain('opaque');
});

test('buffer counts in-flight entries and bytes, drops newest, and serializes pressured writes', async () => {
	const entered = deferred<void>();

	const release = deferred<void>();

	const lines: string[] = [];

	let active = 0;

	let peak = 0;

	const buffer = new BufferedLogSink(
		{
			async write(line) {
				active++;
				peak = Math.max(peak, active);
				lines.push(line);

				if (line === 'first') {
					entered.resolve();
					await release.promise;
				}

				active--;
			},
		},
		{ maxEntries: 2, maxBytes: 16 },
	);

	buffer.write('first', 'info');
	await entered.promise;
	buffer.write('next', 'warn');
	buffer.write('dropped', 'error');
	expect(buffer.snapshot()).toMatchObject({ pendingEntries: 2, pendingBytes: 11, dropped: 1 });
	release.resolve();
	await buffer.flush();
	expect(lines).toEqual(['first', 'next']);
	expect(peak).toBe(1);
	expect(buffer.snapshot()).toMatchObject({ pendingEntries: 0, pendingBytes: 0, written: 2 });
	buffer.write('too-large-for-buffer', 'info');
	expect(buffer.snapshot().dropped).toBe(2);
	await buffer.close();
	buffer.write('after close', 'info');
	expect(buffer.snapshot().dropped).toBe(3);
});

test('buffer flush/close deadlines are bounded, idempotent and preserve explicit sink ownership', async () => {
	const entered = deferred<void>();

	const release = deferred<void>();

	let closed = 0;

	const buffer = new BufferedLogSink(
		{
			async write() {
				entered.resolve();
				await release.promise;
			},
			close() {
				closed++;
				release.resolve();
			},
		},
		{ flushTimeoutMs: 10, closeSink: true },
	);

	buffer.write('pending', 'error');
	await entered.promise;
	const closing = buffer.close();

	expect(buffer.close()).toBe(closing);
	await expect(closing).rejects.toThrow('shutdown failed');
	expect(closed).toBe(1);
	expect(buffer.snapshot().closed).toBe(true);
	const callerManaged = new BufferedLogSink({
		write() {},
		close() {
			closed++;
		},
	});

	await callerManaged.close();
	expect(closed).toBe(1);
});

test('failed output is observed, following entries run, and teardown still closes the sink', async () => {
	let writes = 0;

	let closed = 0;

	const buffer = new BufferedLogSink(
		{
			write() {
				if (++writes === 1) {
					throw new Error('output unavailable');
				}
			},
			close() {
				closed++;
			},
		},
		{ closeSink: true },
	);

	buffer.write('first', 'error');
	buffer.write('second', 'error');
	await expect(buffer.flush()).rejects.toThrow('failed to write');
	expect(buffer.snapshot()).toMatchObject({ failed: 1, written: 1, pendingEntries: 0 });
	await expect(buffer.close()).rejects.toThrow('shutdown failed');
	expect(closed).toBe(1);
	const logger = new Logger('app', {
		sink: { write: () => Promise.reject(new Error('rejected')) },
	});

	logger.error('failure');
	await Promise.resolve();
	expect(logger.failedWrites).toBe(1);
	const throwing = new Logger('app', {
		sink: {
			write() {
				throw new Error('failed');
			},
		},
	});

	throwing.error('failure');
	expect(throwing.failedWrites).toBe(1);
});

test('boot resolves LOG_LEVEL independently and pauses output until resource ownership starts', async () => {
	const captured = output();

	const env = { LOG_LEVEL: 'warn', APP_ENV: 'production' };

	const logging = createApplicationLogging(env, openLogSink({ sink: captured.sink }));

	env.LOG_LEVEL = 'debug';
	logging.logger.info('filtered');
	logging.logger.warn('before ownership');
	await Promise.resolve();
	expect(captured.lines).toEqual([]);
	const services = applicationServices(
		{ CACHE_DRIVER: 'array', QUEUE_DRIVER: 'sync' },
		async () => {
			throw new Error('No database work expected');
		},
		'/tmp',
		{ logging },
	);

	const app = createApplication({
		services,
		providers: [
			{
				name: 'logging.test',
				setup(scope) {
					scope.resolve(LOGGER_TOKEN).error('owned');
				},
			},
		],
	});

	await app.start();
	expect((await app.stop()).successful).toBe(true);
	expect(captured.entries().map((entry) => entry.message)).toEqual(['before ownership', 'owned']);
	expect(logging.sink.snapshot().closed).toBe(true);
	expect(loadApplicationConfig({ DATABASE_URL: 'postgres://fixture/app' }).logLevel).toBe('info');
	for (const LOG_LEVEL of ['invalid', ' info', 'INFO']) {
		expect(() =>
			loadApplicationConfig({ DATABASE_URL: 'postgres://fixture/app', LOG_LEVEL }),
		).toThrow('LOG_LEVEL');
	}
});

test('native HTTP requests keep owners isolated, canonical correlation and template-only paths', async () => {
	const outputs = [output(), output()];

	const servers = outputs.map((captured, index) => {
		const logger = new Logger(`owner-${index}`, { sink: captured.sink });

		const middleware = createRequestLoggingMiddleware(logger);

		return serve({
			env: { APP_ENV: 'production' },
			port: 0,
			hostname: '127.0.0.1',
			logger,
			routes: {
				'/*': (request: Request) =>
					middleware(request, async () => {
						await Promise.resolve();
						appLogger.warn('handler', { requestId: 'forged' });

						return Response.json({ requestId: currentRequestMeta().requestId });
					}),
			},
		});
	});

	try {
		await Promise.all(
			servers.map(async (server, index) => {
				const requestId = `owner-request-${index}`;

				const response = await fetch(new URL('/private-person?token=never-log', server.url), {
					headers: { 'x-request-id': requestId, 'user-agent': 'private-agent' },
				});

				expect(response.status).toBe(200);
				expect(await response.json()).toEqual({ requestId });
				expect(outputs[index]?.entries().map((entry) => entry.requestId)).toEqual([
					requestId,
					requestId,
				]);
				expect(outputs[index]?.lines.join('')).not.toContain('private-person');
				expect(outputs[index]?.lines.join('')).not.toContain('never-log');
			}),
		);
	} finally {
		await Promise.all(servers.map((server) => server.stop(true)));
	}
});

test('worker transport carries its logger across asynchronous polling and drains before log flush', async () => {
	const captured = output();

	const logging = createApplicationLogging(
		{ LOG_LEVEL: 'warn' },
		openLogSink({ sink: captured.sink }),
	);

	const entered = deferred<void>();

	const release = deferred<void>();

	const worker = createQueueWorkerTransport({
		redisUrl: 'redis://127.0.0.1:1',
		registry: new JobRegistry(),
		logger: logging.logger,
		queueServices: {
			recordFailure: async () => {
				throw new Error('Not expected');
			},
			runAttempt: async (_envelope, context, work) => work(context),
		},
		createWorker: () => ({
			requestStop() {
				release.resolve();
			},
			run: async () => {},
			async processNext() {
				appLogger.info('filtered worker info');
				entered.resolve();
				await release.promise;
				appLogger.warn('worker completed');

				return true;
			},
			close() {},
		}),
	});

	const app = createApplication({
		providers: [
			{
				name: 'logs',
				async setup(scope) {
					await scope.acquire({
						name: 'logs',
						open: () => {
							logging.sink.start();

							return { ok: true, value: logging };
						},
						flush: () => logging.sink.flush(),
						close: () => logging.sink.close(),
					});
				},
			},
		],
		transports: [worker.transport],
	});

	await app.start();
	const polling = worker.processNext();

	await entered.promise;
	expect((await app.stop()).successful).toBe(true);
	expect(await polling).toBe(true);
	expect(captured.entries().map((entry) => entry.message)).toEqual(['worker completed']);
	expect(logging.sink.snapshot().closed).toBe(true);
	const outer = output();

	runWithLogger(new Logger('outer', { sink: outer.sink }), () => {
		runWithLogger(appLogger, () => appLogger.info('same owner'));
	});
	expect(outer.entries()[0].channel).toBe('outer');
});

test('invalid buffer bounds fail before output, and sink close failures remain observable', async () => {
	for (const options of [
		{ maxEntries: 0 },
		{ maxBytes: -1 },
		{ flushTimeoutMs: 1.5 },
		{ flushTimeoutMs: 2_147_483_648 },
	]) {
		expect(() => new BufferedLogSink({ write() {} }, options)).toThrow('Invalid');
	}

	const sink = new BufferedLogSink(
		{
			write() {},
			close() {
				throw new Error('close failed');
			},
		},
		{ closeSink: true },
	);

	await expect(sink.close()).rejects.toThrow('shutdown failed');
	const captured = output();

	const logger = new Logger('details', { sink: captured.sink });

	const nested: Record<string, unknown> = {};

	nested.child = { child: { child: { child: { child: {} } } } };
	logger.error('typed values', {
		error: new AggregateError(
			[new Error('secret child'), 'secret non-Error member'],
			'secret aggregate',
			{
				cause: new Error('secret cause'),
			},
		),
		nullValue: null,
		bool: true,
		number: Number.POSITIVE_INFINITY,
		deep: nested,
	});
	const entry = captured.entries()[0];

	expect(entry.error.name).toBe('AggregateError');
	expect(entry.error.errors[0].message).toBe('[redacted]');
	expect(entry.error.errors[1]).toBe('[redacted]');
	expect(JSON.stringify(entry)).not.toContain('secret');
	expect(entry.error.cause.message).toBe('[redacted]');
	expect(entry.nullValue).toBeNull();
	expect(entry.bool).toBe(true);
	expect(entry.number).toBe('Infinity');
	expect(JSON.stringify(entry.deep)).toContain('[truncated]');
});

test('application teardown bounds blocked log output and closes only its explicitly owned sink', async () => {
	const entered = deferred<void>();

	const release = deferred<void>();

	let closed = 0;

	const logging = createApplicationLogging(
		{},
		openLogSink({
			sink: {
				async write() {
					entered.resolve();
					await release.promise;
				},
				close() {
					closed++;
					release.resolve();
				},
			},
			closeSink: true,
			flushTimeoutMs: 10,
		}),
	);

	const app = createApplication({
		services: applicationServices(
			{ CACHE_DRIVER: 'array', QUEUE_DRIVER: 'sync' },
			async () => {
				throw new Error('No database work expected');
			},
			'/tmp',
			{ logging },
		),
		providers: [
			{
				name: 'blocked.logs',
				setup(scope) {
					scope.resolve(LOGGER_TOKEN).error('retained');
				},
			},
		],
	});

	await app.start();
	await entered.promise;
	const stopped = await app.stop();

	expect(stopped.successful).toBe(false);
	expect(closed).toBe(1);
	expect(logging.sink.snapshot().closed).toBe(true);
});

test('startup failure rolls back the acquired logging resource', async () => {
	let closed = 0;

	const logging = createApplicationLogging(
		{},
		openLogSink({
			sink: {
				write() {},
				close() {
					closed++;
				},
			},
			closeSink: true,
		}),
	);

	const app = createApplication({
		services: applicationServices(
			{ CACHE_DRIVER: 'array', QUEUE_DRIVER: 'sync' },
			async () => {
				throw new Error('No database work expected');
			},
			'/tmp',
			{ logging },
		),
		providers: [
			{
				name: 'startup.failure',
				setup(scope) {
					scope.resolve(LOGGER_TOKEN).info('starting');
					throw new Error('setup failed');
				},
			},
		],
	});

	await expect(app.start()).rejects.toThrow();
	expect(closed).toBe(1);
	expect(logging.sink.snapshot().closed).toBe(true);
});

test('large admitted batches yield to native timers and keep the flush deadline effective', async () => {
	let more = true;

	let writes = 0;

	const buffer: BufferedLogSink = new BufferedLogSink(
		{
			write() {
				writes++;

				if (more) {
					buffer.write('next', 'info');
				}
			},
		},
		{ maxEntries: 4, flushTimeoutMs: 10 },
	);

	buffer.write('first', 'info');
	try {
		await expect(buffer.flush()).rejects.toThrow('deadline');
		expect(writes).toBeGreaterThanOrEqual(64);
		expect(buffer.snapshot().pendingEntries).toBeLessThanOrEqual(4);
	} finally {
		more = false;
		await buffer.close().catch(() => {});
		await new Promise<void>((resolve) => setImmediate(resolve));
		await buffer.flush();
	}
});

test('a write between an empty drain and its finalizer starts a new drain', async () => {
	const lines: string[] = [];

	const output = new BufferedLogSink({
		write(line) {
			lines.push(line);

			if (line === 'first') {
				queueMicrotask(() => queueMicrotask(() => output.write('second', 'info')));
			}
		},
	});

	output.write('first', 'info');
	await output.flush();

	expect(lines).toEqual(['first', 'second']);
	expect(output.snapshot()).toMatchObject({ pendingEntries: 0, written: 2, dropped: 0 });
	await output.close();
});

test('the logger bounds wide records and still emits a message for invalid context', () => {
	const entries: unknown[] = [];

	const logger = new Logger('jobs', {
		sink: {
			write(line) {
				entries.push(JSON.parse(line));
			},
		},
	});

	const wide = Object.fromEntries(
		Array.from({ length: 10 }, (_, index) => [
			`group${index}`,
			Array.from({ length: 32 }, () => 1),
		]),
	);

	logger.info('bounded', wide);
	Reflect.apply(logger.info, logger, ['plain', null]);

	expect(entries).toHaveLength(2);
	expect(entries[0]).toHaveProperty('group0');
	expect(entries[0]).not.toHaveProperty('group9');
	expect(entries[1]).toMatchObject({ message: 'plain', channel: 'jobs' });
	expect(logger.failedWrites).toBe(0);
});

test.each([
	[true, 1],
	[false, 0],
])(
	'a boot that refuses its logging options closes the sink only with closeSink: %p',
	async (closeSink, expected) => {
		let closed = 0;

		const application = composeApplication(
			{
				name: 'test',
				logging: {
					closeSink,
					maxEntries: 0,
					sink: {
						write() {},
						close() {
							closed++;
						},
					},
				},
			},
			{ root: tmpdir() },
		);

		await expect(application.boot({ environment: {} })).rejects.toThrow('Invalid maxEntries.');
		expect(closed).toBe(expected);
	},
);

test('a sink that cannot be closed does not hide why the logging options were refused', async () => {
	const application = composeApplication(
		{
			name: 'test',
			logging: {
				closeSink: true,
				maxEntries: 0,
				sink: {
					write() {},
					close() {
						throw new Error('close failed');
					},
				},
			},
		},
		{ root: tmpdir() },
	);

	await expect(application.boot({ environment: {} })).rejects.toThrow('Invalid maxEntries.');
});
