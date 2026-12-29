import { expect, mock, spyOn, test } from 'bun:test';

import { queueFailedCommand } from '#cli/queueFailed';
import { JobRegistry } from '#core/queue/jobRegistry';
import { createSystemQueueServices } from '#core/queue/queueServices';
import { createApplication } from '#core/runtime/application';

test('requires a valid row ID before booting', async () => {
	const boot = mock(() => {
		throw new Error('must not boot');
	});

	for (const id of ['0', '-1', '1e2', '9223372036854775808']) {
		await expect(queueFailedCommand(boot, id)).rejects.toThrow('queue:failed');
	}

	expect(boot).not.toHaveBeenCalled();
});

test('inspection bounds and masks an exception and shows the job id fit for a terminal', async () => {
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
		queueTransport: { retryFailedJob: async () => true },
		queueServices: {
			...createSystemQueueServices(invoke),
			findFailure: async () => ({
				id: 1,
				job_id: 'acme:queue:default:stream/678ace46-2183\u001b[2J\nidentifier',
				job_name: 'email',
				failed_at: new Date(0),
				exception: 'SMTP redis://mail:hunter2@10.0.0.1 password=hunter3 unavailable\nprivate stack',
			}),
		},
	});

	try {
		await queueFailedCommand(boot, '1');
		expect(output.mock.calls).toEqual([
			[
				'#1 email failed at 1970-01-01T00:00:00.000Z [acme:queue:default:stream/678ace46-2183 [2J] See worker diagnostics',
			],
			['The failure message can hold personal data:'],
			['SMTP redis://[redacted]@10.0.0.1 password=[redacted] unavailable'],
		]);

		output.mockClear();
		await queueFailedCommand(boot, '1', { json: true });
		expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
			id: '1',
			jobId: 'acme:queue:default:stream/678ace46-2183 [2J',
			message: 'SMTP redis://[redacted]@10.0.0.1 password=[redacted] unavailable',
		});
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
		queueTransport: { retryFailedJob: async () => true },
		queueServices: createSystemQueueServices(invoke),
	});

	const failure = await queueFailedCommand(boot).catch((error: unknown) => error);

	expect(failure).toBeInstanceOf(AggregateError);
	expect(failure).toMatchObject({ errors: [query, shutdown] });
	expect(application.state.phase).toBe('stopped');
});

test('the failed jobs are listed in a table', async () => {
	const application = createApplication({ providers: [] });

	await application.start();
	const invoke = mock(() => {
		throw new Error('unexpected query');
	});

	const output = spyOn(console, 'log').mockImplementation(() => {});

	const row = { id: 7, job_id: 'job-7', job_name: 'email', failed_at: new Date(0) };

	try {
		await queueFailedCommand(() => ({
			application,
			invoke,
			registry: new JobRegistry(),
			queueTransport: { retryFailedJob: async () => true },
			queueServices: {
				...createSystemQueueServices(invoke),
				listRecent: async () => [{ ...row, payload: {}, exception: 'private' }],
			},
		}));
		expect(String(output.mock.calls[0]?.[0]).split('\n')).toEqual([
			'  id  job    failed at                 job id  reason',
			'  7   email  1970-01-01T00:00:00.000Z  job-7   See worker diagnostics',
		]);
	} finally {
		output.mockRestore();
		await application.stop();
	}
});
