import { expect, mock, test } from 'bun:test';

import { queueFailedCommand } from '@getstrata/cli/queueFailed';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import { createSystemQueueServices } from '@getstrata/core/queue/queueServices';
import { createApplication } from '@getstrata/core/runtime/application';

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
