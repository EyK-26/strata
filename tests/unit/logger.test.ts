import { afterEach, expect, spyOn, test } from 'bun:test';

import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { Logger, maskSensitiveText, standardLogSink } from '#core/logging/logger';

const spies: Array<{ mockRestore(): void }> = [];

afterEach(() => {
	for (const spy of spies.splice(0)) {
		spy.mockRestore();
	}
});

function capture() {
	const log = spyOn(console, 'log').mockImplementation(() => {});

	const error = spyOn(console, 'error').mockImplementation(() => {});

	spies.push(log, error);

	const entries = (calls: unknown[][]) =>
		calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);

	return { log: () => entries(log.mock.calls), error: () => entries(error.mock.calls) };
}

test('warnings are structured JSON lines on stdout with the channel and context', () => {
	const output = capture();

	runWithRequestMeta({ ipAddress: null, userAgent: null, requestId: 'req-1' }, () => {
		new Logger('billing').warn('Card expiring soon', { requestId: 'forged', customer: 7 });
	});

	expect(output.error()).toEqual([]);
	expect(output.log()).toEqual([
		{
			level: 'warn',
			channel: 'billing',
			message: 'Card expiring soon',
			timestamp: expect.any(String),
			requestId: 'req-1',
			customer: 7,
		},
	]);
});

test('only errors are written to stderr', () => {
	const output = capture();

	const logger = new Logger();

	logger.debug('d');
	logger.info('i');
	logger.warn('w');
	logger.error('e');

	expect(output.log().map(({ level, channel }) => [level, channel])).toEqual([
		['debug', 'app'],
		['info', 'app'],
		['warn', 'app'],
	]);
	expect(output.error().map(({ level, message }) => [level, message])).toEqual([['error', 'e']]);
});

test('masks a connection URL password with or without a user name, and no path', () => {
	expect(maskSensitiveText('redis://:secret-value@host/0 postgres://app:other@db/x')).toBe(
		'redis://[redacted]@host/0 postgres://[redacted]@db/x',
	);
	expect(maskSensitiveText('http://h:80/x@y')).toBe('http://h:80/x@y');
});

test.each([
	[
		'JSON members',
		'{"password":"hunter2","api_key":"sk_1"}',
		'{"password":"[redacted]","api_key":"[redacted]"}',
	],
	[
		'escaped JSON members',
		String.raw`{\"password\":\"hunter2\"}`,
		String.raw`{\"password\":\"[redacted]\"}`,
	],
	[
		'a quoted value with spaces',
		"client_secret: 'two words' left",
		"client_secret: '[redacted]' left",
	],
	[
		'form pairs',
		'client_secret=abc&access_token=def&page=2',
		'client_secret=[redacted]&access_token=[redacted]&page=2',
	],
	['an environment assignment', 'STRIPE_SECRET_KEY=sk_live_1', 'STRIPE_SECRET_KEY=[redacted]'],
	['a camel case name', 'clientSecret => abc', 'clientSecret => [redacted]'],
	['an ampersand in a value', 'password=a&b', 'password=[redacted]'],
	['an unfinished value', '"password":"hunt', '"password":"[redacted]'],
	['a token authorization', 'Authorization: Token abc123', 'Authorization: Token [redacted]'],
	['a bearer authorization', 'authorization: Bearer abc123', 'authorization: Bearer [redacted]'],
	['a bare authorization', 'Proxy-Authorization=abc123', 'Proxy-Authorization=[redacted]'],
	[
		'an authorization member',
		'{"Authorization":"ApiKey abc123"}',
		'{"Authorization":"ApiKey [redacted]"}',
	],
])('masks %s', (_form, line, masked) => {
	expect(maskSensitiveText(line)).toBe(masked);
});

test('keeps the names of errors and ordinary settings', () => {
	const line = 'TokenExpiredError: jwt expired; page=2 tokenizer: simple';

	expect(maskSensitiveText(line)).toBe(line);
});

test.each([
	['one word', 'a'],
	['dashed words', 'a-'],
	['a credential name repeated', 'password'],
	['colons after a scheme', 'a://:'],
	['quotes and backslashes', 'password="\\'],
	['blank space after a name', 'authorization   '],
])('masks a 100 KB line of %s in linear time', (_shape, unit) => {
	const line = unit.repeat(Math.ceil(100_000 / unit.length));

	const started = performance.now();

	maskSensitiveText(line, line.length);
	maskSensitiveText(`postgres://${line}`, line.length + 16);

	// Backtracking over this much takes many seconds.
	expect(performance.now() - started).toBeLessThan(1000);
});

test('the standard sink drops a line whose reader has gone and reports other failures', async () => {
	const write = spyOn(Bun, 'write');

	spies.push(write);
	write.mockRejectedValueOnce(Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));

	await standardLogSink.write('gone', 'info');

	write.mockRejectedValueOnce(Object.assign(new Error('no space'), { code: 'ENOSPC' }));

	await expect(Promise.resolve(standardLogSink.write('full', 'error'))).rejects.toThrow('no space');
});
