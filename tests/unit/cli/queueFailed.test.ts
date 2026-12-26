import { expect, mock, spyOn, test } from 'bun:test';

import { queueFailedCommand } from '#cli/queueFailed';
import { JobRegistry } from '#core/queue/jobRegistry';
import { createSystemQueueServices } from '#core/queue/queueServices';
import { createApplication } from '#core/runtime/application';

test('requires a valid row ID before booting', async () => {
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
		await expect(queueFailedCommand(boot, args)).rejects.toThrow('queue:failed');
	}

	expect(boot).not.toHaveBeenCalled();
});

test('inspection bounds and masks an exception and masks custom identifiers', async () => {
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
		config: { environment: 'production', production: true, shutdownTimeoutMs: 1000 },
		queueCapabilities: { failedJobs: undefined },
		queueServices: {
			...createSystemQueueServices(invoke),
			findFailure: async () => ({
				id: 1,
				job_id: 'custom\nidentifier',
				job_name: 'email',
				failed_at: new Date(0),
				exception: 'SMTP redis://mail:hunter2@10.0.0.1 password=hunter3 unavailable\nprivate stack',
			}),
		},
	});

	try {
		await queueFailedCommand(boot, ['1', '--show-reason']);
		expect(output.mock.calls).toEqual([
			['#1 email failed at 1970-01-01T00:00:00.000Z [custom] See worker diagnostics'],
			['SMTP redis://[redacted]@10.0.0.1 password=[redacted] unavailable'],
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
