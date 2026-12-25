import { expect, mock, spyOn, test } from 'bun:test';

import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import { createSystemQueueServices } from '@getstrata/core/queue/queueServices';
import { createApplication } from '@getstrata/core/runtime/application';

import { queueFailedCommand } from '../../../packages/strata-cli/src/queueFailed';

test('requires a valid row ID and an explicit local environment before booting', async () => {
	const boot = mock(() => {
		throw new Error('must not boot');
	});

	for (const args of [
		['1'],
		['--show-reason'],
		['--show-reason', '--show-reason'],
		['0', '--show-reason'],
		['9223372036854775808', '--show-reason'],
	]) {
		await expect(queueFailedCommand(boot, args, { APP_ENV: 'local' })).rejects.toThrow(
			'queue:failed',
		);
	}

	for (const environment of [
		{},
		{ APP_ENV: 'production' },
		{ APP_ENV: 'staging' },
		{ APP_ENV: 'test' },
		{ APP_ENV: 'local', NODE_ENV: 'production' },
	]) {
		await expect(queueFailedCommand(boot, ['1', '--show-reason'], environment)).rejects.toThrow(
			'requires APP_ENV=local',
		);
	}

	expect(boot).not.toHaveBeenCalled();
});

test('refuses detail before reading a row when the boot resolves to production', async () => {
	const application = createApplication({ providers: [] });

	const invoke = mock(() => {
		throw new Error('must not read any jobs');
	});

	await application.start();
	const boot = () => ({
		application,
		config: { environment: 'local', production: true, shutdownTimeoutMs: 1000 },
		invoke,
		queueCapabilities: { failedJobs: undefined },
		queueServices: createSystemQueueServices(invoke),
		registry: new JobRegistry(),
	});

	await expect(
		queueFailedCommand(boot, ['1', '--show-reason'], { APP_ENV: 'local' }),
	).rejects.toThrow('requires APP_ENV=local');
	expect(invoke).not.toHaveBeenCalled();
	expect(application.state.phase).toBe('stopped');
});

test('local inspection bounds unclassified exceptions and masks custom identifiers', async () => {
	const application = createApplication({ providers: [] });

	await application.start();
	const invoke = mock(() => {
		throw new Error('unexpected query');
	});

	const output = spyOn(console, 'log').mockImplementation(() => {});

	const boot = () => ({
		application,
		invoke,
		registry: new JobRegistry(),
		config: { environment: 'local', production: false, shutdownTimeoutMs: 1000 },
		queueCapabilities: { failedJobs: undefined },
		queueServices: {
			...createSystemQueueServices(invoke),
			findFailure: async () => ({
				id: 1,
				job_id: 'custom\nidentifier',
				job_name: 'email',
				failed_at: new Date(0),
				exception: 'SMTP unavailable\nprivate stack',
			}),
		},
	});

	try {
		await queueFailedCommand(boot, ['1', '--show-reason'], { APP_ENV: 'local' });
		expect(output.mock.calls).toEqual([
			['#1 email failed at 1970-01-01T00:00:00.000Z [custom] See worker diagnostics'],
			['SMTP unavailable'],
		]);
	} finally {
		output.mockRestore();
		await application.stop();
	}
});

test('queue inspection preserves both a failed lookup and a rejected shutdown', async () => {
	const application = createApplication({ providers: [] });

	await application.start();
	const query = new Error('lookup failed');

	const shutdown = new Error('shutdown failed');

	const invoke = mock(() => {
		throw query;
	});

	const boot = () => ({
		application: {
			...application,
			stop: async () => {
				await application.stop();
				throw shutdown;
			},
		},
		invoke,
		registry: new JobRegistry(),
		queueCapabilities: { failedJobs: undefined },
		queueServices: createSystemQueueServices(invoke),
	});

	const failure = await queueFailedCommand(boot).catch((error: unknown) => error);

	expect(failure).toBeInstanceOf(AggregateError);
	expect(failure).toMatchObject({ errors: [query, shutdown] });
	expect(application.state.phase).toBe('stopped');
});
