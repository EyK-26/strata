import { describe, expect, spyOn, test } from 'bun:test';

import type { InProcessCronJob } from '@getstrata/core/scheduler/osCron';
import {
	assertScheduleExpression,
	DEFAULT_SCHEDULE_RUN_EXPRESSION,
	isScheduleExpressionDue,
	OS_CRON_JOB_TITLE,
	parseScheduleExpression,
} from '@getstrata/core/scheduler/osCron';

describe('osCron helpers', () => {
	test('parseScheduleExpression returns the next fire time', () => {
		const next = parseScheduleExpression(
			DEFAULT_SCHEDULE_RUN_EXPRESSION,
			new Date('2026-01-01T12:34:56Z'),
		);

		expect(next).toBeInstanceOf(Date);
		expect(next?.getTime()).toBeGreaterThan(Date.parse('2026-01-01T12:34:56Z'));
	});

	test('exports stable OS cron metadata', () => {
		expect(OS_CRON_JOB_TITLE).toBe('getstrata-schedule-run');
		expect(DEFAULT_SCHEDULE_RUN_EXPRESSION).toBe('* * * * *');
	});

	test('isScheduleExpressionDue uses the current minute window', () => {
		expect(isScheduleExpressionDue('0 2 * * *', new Date('2026-01-01T02:00:30Z'))).toBe(true);
		expect(isScheduleExpressionDue('0 2 * * *', new Date('2026-01-01T02:01:00Z'))).toBe(false);
		expect(isScheduleExpressionDue('@hourly', new Date('2026-01-01T13:00:00Z'))).toBe(true);
	});

	test('assertScheduleExpression rejects invalid cron', () => {
		expect(() => assertScheduleExpression('* * * * *')).not.toThrow();
		expect(() => assertScheduleExpression('0 2 * *')).toThrow(/Unsupported schedule expression/);
	});
});

describe('registerInProcessScheduleRunner', () => {
	test('registers and stops an in-process cron job', async () => {
		const { registerInProcessScheduleRunner } = await import('@getstrata/core/scheduler/osCron');

		let runs = 0;

		const job = registerInProcessScheduleRunner(async () => {
			runs += 1;
		}, '@hourly');

		expect(job.cron).toBe('@hourly');
		job.stop();
		expect(runs).toBe(0);
	});
});

describe('osCron edge cases', () => {
	test('impossible calendar dates are never due and are rejected at registration', () => {
		expect(parseScheduleExpression('0 0 30 2 *')).toBeNull();
		expect(isScheduleExpressionDue('0 0 30 2 *', new Date('2026-02-28T00:00:00Z'))).toBe(false);
		expect(() => assertScheduleExpression('0 0 30 2 *')).toThrow(
			'Unsupported schedule expression "0 0 30 2 *".',
		);
	});

	test('in-process runner awaits the scheduled callback and unrefs the job', async () => {
		const { registerInProcessScheduleRunner } = await import('@getstrata/core/scheduler/osCron');

		let fire: (() => void | Promise<void>) | undefined;

		let unrefs = 0;

		const job: InProcessCronJob = {
			cron: '',
			stop: () => job,
			ref: () => job,
			unref: () => {
				unrefs += 1;

				return job;
			},
		};

		const runs: string[] = [];

		const registered = registerInProcessScheduleRunner(
			async () => {
				runs.push('ran');
			},
			'@hourly',
			(schedule, handler) => {
				expect(schedule).toBe('@hourly');
				fire = handler;

				return job;
			},
		);

		expect(registered).toBe(job);
		expect(unrefs).toBe(1);
		await fire?.();
		expect(runs).toEqual(['ran']);
	});

	test('install and uninstall delegate to the OS cron boundary without touching crontab', async () => {
		const { installOsScheduleRunner, uninstallOsScheduleRunner } =
			await import('@getstrata/core/scheduler/osCron');

		const calls: unknown[][] = [];

		await installOsScheduleRunner(
			'/srv/app/worker.ts',
			'*/5 * * * *',
			'custom-title',
			async (...args) => {
				calls.push(['install', ...args]);
			},
		);
		await installOsScheduleRunner('/srv/app/worker.ts', undefined, undefined, async (...args) => {
			calls.push(['install', ...args]);
		});
		await uninstallOsScheduleRunner('custom-title', async (title) => {
			calls.push(['remove', title]);
		});
		await uninstallOsScheduleRunner(undefined, async (title) => {
			calls.push(['remove', title]);
		});

		expect(calls).toEqual([
			['install', '/srv/app/worker.ts', '*/5 * * * *', 'custom-title'],
			['install', '/srv/app/worker.ts', DEFAULT_SCHEDULE_RUN_EXPRESSION, OS_CRON_JOB_TITLE],
			['remove', 'custom-title'],
			['remove', OS_CRON_JOB_TITLE],
		]);
	});

	test('install failures propagate to the caller', async () => {
		const { installOsScheduleRunner } = await import('@getstrata/core/scheduler/osCron');

		await expect(
			installOsScheduleRunner('/srv/app/worker.ts', undefined, undefined, async () => {
				throw new Error('crontab unavailable');
			}),
		).rejects.toThrow('crontab unavailable');
	});
});

test.each([
	new Error('confidential input'),
	Object.assign(new AggregateError([], 'confidential input'), {
		failedTasks: ['forged task secret'],
	}),
	Object.assign(new AggregateError([], 'confidential input'), {
		failedTasks: [{ detail: 'untrusted' }],
	}),
])(
	'a runner failure before task dispatch logs no invented task identifiers (%#)',
	async (failure) => {
		const { registerInProcessScheduleRunner } = await import('@getstrata/core/scheduler/osCron');

		const log = spyOn(console, 'error').mockImplementation(() => {});

		let fire: (() => void | Promise<void>) | undefined;

		try {
			registerInProcessScheduleRunner(
				() => {
					throw failure;
				},
				undefined,
				(cron, handler) => {
					fire = handler;
					const job = { cron, stop: () => job, ref: () => job, unref: () => job };

					return job;
				},
			);
			await fire?.();
			expect(log).toHaveBeenCalledTimes(1);
			const record = String(log.mock.calls[0]?.[0]);

			expect(record).toContain('In-process scheduler occurrence failed');
			expect(record).not.toContain('failedTasks');
			expect(record).not.toContain('confidential input');
			expect(record).not.toContain('forged task secret');
		} finally {
			log.mockRestore();
		}
	},
);
