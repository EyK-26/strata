import { expect, test } from 'bun:test';

test('native Bun log writes preserve JSON lines, stream levels and ordinary console output', async () => {
	const loggerPath = new URL('../../src/core/logging/logger.ts', import.meta.url).href;

	const child = Bun.spawn(
		[
			process.execPath,
			'--eval',
			`
		import { BufferedLogSink, Logger, standardLogSink } from ${JSON.stringify(loggerPath)};
		const sink = new BufferedLogSink(standardLogSink);
		const logger = new Logger('native-child', { level: 'info', sink });
		logger.debug('filtered');
		logger.info('information');
		logger.warn('warning');
		logger.error('failure', { error: new Error('password=must-not-appear') });
		await sink.close();
		console.log('CLI progress remains ordinary text');
	`,
		],
		{ stdout: 'pipe', stderr: 'pipe', env: {} },
	);

	const [stdout, stderr, status] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);

	expect(status).toBe(0);
	const lines = stdout.trim().split('\n');

	expect(lines.pop()).toBe('CLI progress remains ordinary text');
	expect(lines.map((line) => JSON.parse(line).message)).toEqual(['information', 'warning']);
	expect(JSON.parse(stderr.trim())).toMatchObject({
		level: 'error',
		channel: 'native-child',
		message: 'failure',
		error: { name: 'Error', message: '[redacted]' },
	});
	expect(stdout + stderr).not.toContain('must-not-appear');
	expect(stdout + stderr).not.toContain('filtered');
});
