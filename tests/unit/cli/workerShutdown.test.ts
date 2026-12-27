import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCli } from '#cli/runCli';

import { restoreEnvVar } from '../../helpers/restoreEnv';

import { writeFakeApplication } from './fakeApplication';
import { captureConsole } from './helpers';

const environment = {
	APP_ENV: 'local',
	QUEUE_DRIVER: 'redis',
	REDIS_URL: 'redis://unused',
	SCHEDULER_COORDINATION: 'single-runner',
	FEATURE_SIEM_EXPORT: 'false',
	QUEUE_METRICS_PORT: undefined,
};

const previous = Object.fromEntries(
	Object.keys(environment).map((name) => [name, process.env[name]]),
);

let root = '';

beforeAll(async () => {
	for (const [name, value] of Object.entries(environment)) {
		restoreEnvVar(name, value);
	}

	root = await mkdtemp(join(tmpdir(), 'strata-unclean-stop-'));

	// `context.dispose()` rejects when the application's stop is unsuccessful, as a boot's does.
	await writeFile(
		join(root, 'application.ts'),
		`
const idle = { start: async () => {}, stop: async () => {} };

export async function boot() {
	const application = {
		stop: async () => {
			console.log('application stopped');

			return { successful: false, snapshot: { errors: [{ error: new Error('pool left open') }] } };
		},
	};

	return {
		application,
		context: {
			dispose: async () => {
				if (!(await application.stop()).successful) {
					throw new Error('Application shutdown is incomplete.');
				}
			},
		},
		worker: idle,
		outboxWorker: idle,
		schedule: async () => ({ tasksList: () => [], dueOccurrences: () => [], dueTasks: () => [] }),
	};
}
`,
	);
	await writeFakeApplication(root, 'application.ts');
});

afterAll(async () => {
	for (const [name, value] of Object.entries(previous)) {
		restoreEnvVar(name, value);
	}

	await rm(root, { recursive: true, force: true });
});

test.each(['queue:work', 'outbox:work', 'schedule:run'])(
	'%s stops its application once and fails when the stop is unsuccessful',
	async (command) => {
		const output = captureConsole();

		try {
			expect(await runCli([command], { cwd: root })).toBe(1);
		} finally {
			output.restore();
		}

		expect(output.logs.filter((line) => line === 'application stopped')).toHaveLength(1);
		expect(output.errors.join('\n')).toContain(
			command === 'schedule:run'
				? 'Application shutdown is incomplete.'
				: 'Application shutdown did not complete cleanly.',
		);
	},
);
