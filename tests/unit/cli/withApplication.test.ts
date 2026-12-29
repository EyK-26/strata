import { expect, spyOn, test } from 'bun:test';

import * as loader from '#cli/loadApplication';
import { runApplicationCommand } from '#cli/projectCommands';
import { withApplication } from '#cli/withApplication';

import type { ComposedApplication } from '../../../src/bootstrap/application';
import { commandsOver } from '../../helpers/operatorCommands';

/** An application whose stop records itself, and fails with `failure` when one is given. */
function booted(seen: string[], failure?: unknown, successful = true) {
	return {
		application: {
			stop: async () => {
				seen.push('stop');

				if (failure) {
					throw failure;
				}

				return { successful, snapshot: { errors: [] } };
			},
		},
	};
}

test('a command boots, works and stops its application once', async () => {
	const seen: string[] = [];

	expect(
		await withApplication(
			() => booted(seen),
			() => {
				seen.push('work');

				return 17;
			},
		),
	).toBe(17);
	expect(seen).toEqual(['work', 'stop']);
});

test('a failed command still stops the application and keeps its own error', async () => {
	const error = new Error('command failed');

	const seen: string[] = [];

	await expect(
		withApplication(
			() => booted(seen),
			() => {
				throw error;
			},
		),
	).rejects.toBe(error);
	expect(seen).toEqual(['stop']);
});

test('a failed or unclean stop fails a command that succeeded', async () => {
	const error = new Error('stop failed');

	await expect(
		withApplication(
			() => booted([], error),
			() => 17,
		),
	).rejects.toBe(error);
	await expect(
		withApplication(
			() => booted([], undefined, false),
			() => 17,
		),
	).rejects.toThrow('Application shutdown did not complete cleanly.');
});

test('a command and a stop that both fail keep both errors, the command as the cause', async () => {
	const primary = new Error('command failed');

	const cleanup = new Error('stop failed');

	const failure = await withApplication(
		() => booted([], cleanup),
		() => {
			throw primary;
		},
	).catch((error: unknown) => error);

	expect(failure).toBeInstanceOf(AggregateError);
	expect((failure as AggregateError).errors).toEqual([primary, cleanup]);
	expect((failure as AggregateError).cause).toBe(primary);
});

test('the failed-job commands keep a failed boot, and refuse a wrong line before they boot', async () => {
	let boots = 0;

	const run = commandsOver(async () => {
		boots++;
		throw new Error('boot failed');
	});

	await expect(run('queue:failed')).rejects.toThrow('boot failed');
	await expect(run('queue:flush-failed')).rejects.toThrow('--force');
	await expect(run('queue:flush-failed', '--force')).rejects.toThrow('boot failed');
	await expect(run('queue:retry', '1')).rejects.toThrow('boot failed');
	await expect(run('queue:retry', 'invalid')).rejects.toThrow(
		'queue:retry takes the id of a failed job, from 1 to 2147483647, or all.',
	);
	expect(boots).toBe(3);
});

test.each<[string, ...string[]]>([
	['queue:failed'],
	['queue:retry', '1'],
	['queue:flush-failed', '--force'],
	['queue:recover-quarantined', '--force'],
	['outbox:failed'],
	['outbox:retry', '1', 'listener'],
	['outbox:forget', '1', 'listener'],
	['prune'],
	['schedule:list'],
	['schedule:run'],
	['queue:work'],
	['outbox:work'],
])('%s boots in the environment it was started in', async (name, ...argv) => {
	const environment = Object.freeze({ ...process.env, STRATA_TEST_MARK: name });

	const booted: unknown[] = [];

	const run = commandsOver((options) => {
		booted.push(options.environment);
		throw new Error('boot failed');
	}, environment);

	const logged = spyOn(console, 'error').mockImplementation(() => {});

	try {
		await expect(run(name, ...argv)).rejects.toThrow('boot failed');
	} finally {
		logged.mockRestore();
	}

	expect(booted).toEqual([environment]);
});

test('an application command boots in the environment it was started in', async () => {
	const environment = Object.freeze({ STRATA_TEST_MARK: 'application command' });

	const booted: unknown[] = [];

	const loaded = spyOn(loader, 'loadApplication').mockResolvedValue({
		boot: async (options: { environment?: unknown }) => {
			booted.push(options.environment);
			throw new Error('boot failed');
		},
	} as unknown as ComposedApplication);

	try {
		await expect(
			runApplicationCommand(
				{ root: process.cwd() },
				{ description: 'Sync.', run() {} },
				{ args: {}, options: {}, environment },
			),
		).rejects.toThrow('boot failed');
	} finally {
		loaded.mockRestore();
	}

	expect(booted).toEqual([environment]);
});
