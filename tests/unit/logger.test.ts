import { afterEach, expect, spyOn, test } from 'bun:test';

import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { Logger, maskSensitiveText, standardLogSink } from '@getstrata/core/logging/logger';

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

test('the standard sink drops a line whose reader has gone and reports other failures', async () => {
	const write = spyOn(Bun, 'write');

	spies.push(write);
	write.mockRejectedValueOnce(Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));

	await standardLogSink.write('gone', 'info');

	write.mockRejectedValueOnce(Object.assign(new Error('no space'), { code: 'ENOSPC' }));

	await expect(Promise.resolve(standardLogSink.write('full', 'error'))).rejects.toThrow('no space');
});
