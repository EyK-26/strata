/** What test files share with `shareApplication()`, most of it in `bun test` processes of their own. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { join, resolve } from 'node:path';

import { RedisClient, SQL } from 'bun';

import { postgresUrlOptions } from '#core/database/postgresNative';

import { shareApplication } from '../../src/bootstrap/testing';
import { applicationForFile, leaveApplication } from '../../src/bootstrap/testing/sharing';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { testDatabase } from '../helpers/testDatabase';

const root = resolve(import.meta.dir, '../fixtures/sharedApplication');

const database = testDatabase('sharing');

beforeAll(database.create);

// What the test of one process keeps stops after it, before its database goes.
shareApplication();

afterAll(database.drop);

async function run(
	files: readonly string[],
	{ config = 'shared', ...env }: Record<string, string> = {},
) {
	const child = Bun.spawn(
		[
			process.execPath,
			'test',
			'--timeout=120000',
			`--config=${config}.toml`,
			...files.map((file) => `./${join('files', file)}.ts`),
		],
		{
			cwd: root,
			env: {
				PATH: process.env.PATH,
				APP_ENV: 'test',
				OTEL_SDK_DISABLED: 'true',
				SIGNED_URL_SECRET: 'sharing-signing-secret-of-sufficient-length',
				...database.urls,
				TEST_OPERATIONS_DATABASE_URL: '',
				...env,
			},
			stdout: 'pipe',
			stderr: 'pipe',
		},
	);

	const [output, errors] = await Promise.all([child.stdout.text(), child.stderr.text()]);

	return {
		code: await child.exited,
		errors,
		steps: output.split('\n').filter((line) => /^(open|visit|close) /.test(line)),
	};
}

/** The copies of the test database that exist now. */
async function copies(): Promise<string[]> {
	const { pathname } = new URL(database.urls.TEST_MIGRATION_DATABASE_URL);

	const admin = new SQL({ ...postgresUrlOptions(database.server.href), max: 1 });

	try {
		const found = await admin.unsafe<{ datname: string }[]>(
			'SELECT datname FROM pg_database WHERE starts_with(datname, $1)',
			[`${pathname.slice(1)}_w`],
		);

		return found.map(({ datname }) => datname);
	} finally {
		await admin.close();
	}
}

test.each([
	['one', 'two'],
	['two', 'one'],
])(
	'%s and %s use one application, and neither finds anything of the other',
	async (first, second) => {
		const { code, errors, steps } = await run([first, second]);

		expect({ code, errors }).toEqual({ code: 0, errors: expect.stringContaining('2 pass') });
		expect(steps).toEqual(['open 1', `visit ${first}`, `visit ${second}`, 'close 1']);
		expect(await copies()).toEqual([]);
	},
);

test('the jobs and values a file left in Redis are gone for the next one', async () => {
	const redis = new RedisClient(process.env.REDIS_URL);

	const keys = async () => new Set<string>(await redis.send('KEYS', ['*test-*']));

	try {
		const before = await keys();

		const { code, errors, steps } = await run(['one', 'two'], {
			REDIS_DRIVERS: '1',
			CACHE_DRIVER: 'redis',
			QUEUE_DRIVER: 'redis',
			TEST_REDIS_URL: process.env.REDIS_URL ?? '',
		});

		expect({ code, errors }).toEqual({ code: 0, errors: expect.stringContaining('2 pass') });
		expect(steps).toEqual(['open 1', 'visit one', 'visit two', 'close 1']);
		expect([...(await keys())].filter((key) => key.includes('shared') && !before.has(key))).toEqual(
			[],
		);
	} finally {
		redis.close();
	}
});

test('without shareApplication() every file has an application of its own', async () => {
	const { code, steps } = await run(['one', 'two'], { config: 'apart' });

	expect(code).toBe(0);
	expect(steps).toEqual(['open 1', 'visit one', 'close 1', 'open 2', 'visit two', 'close 2']);
});

test('a file that asks for something else, or changes what a reset leaves, is on its own', async () => {
	const { code, errors, steps } = await run([
		'one',
		// Its own beside the shared one, which the next file finds again.
		'service',
		'two',
		'setting',
		'stopping',
		'altering',
		'three',
	]);

	expect({ code, errors }).toEqual({ code: 0, errors: expect.stringContaining(' 0 fail') });
	expect(steps).toEqual([
		'open 1',
		'visit one',
		'open 2',
		'visit service',
		'close 2',
		'visit two',
		'close 1',
		'open 3',
		'visit setting',
		'close 3',
		'open 4',
		'visit stopping',
		'close 4',
		'open 5',
		'visit altering',
		'close 5',
		'open 6',
		'visit three',
		'close 6',
	]);
	expect(await copies()).toEqual([]);
});

test('an application that does not stop cleanly fails the run', async () => {
	const { code, errors, steps } = await run(['one', 'two'], { STUCK: '1' });

	expect(errors).toContain('2 pass');
	expect(errors).toContain('The application did not stop cleanly.');
	expect(code).not.toBe(0);
	expect(steps.at(-1)).toBe('close 1');
	expect(await copies()).toEqual([]);
});

test('a file that leaves a transaction open fails, and the next one has another application', async () => {
	const { code, errors, steps } = await run(['open', 'two']);

	expect(code).not.toBe(0);
	expect(errors).toContain('A test left a transaction open in the test database');
	expect(errors).toContain('(pass) two');
	expect(steps).toEqual(['open 1', 'visit open', 'close 1', 'open 2', 'visit two', 'close 2']);
	expect(await copies()).toEqual([]);
});

test('the copy of a killed run is replaced by the next one', async () => {
	const { code } = await run(['one', 'killed']);

	expect(code).not.toBe(0);

	const left = await copies();

	expect(left).toHaveLength(1);
	expect((await run(['one'])).code).toBe(0);
	expect(await copies()).toEqual([]);
});

const request = () => ({
	root,
	environment: {
		SIGNED_URL_SECRET: 'sharing-signing-secret-of-sufficient-length',
		OTEL_SDK_DISABLED: 'true',
		...database.urls,
		TEST_OPERATIONS_DATABASE_URL: '',
	},
});

test('an application boots from the settings its request was compared with', async () => {
	const before = process.env.APP_NAME;

	process.env.APP_NAME = 'requested';
	try {
		const booting = applicationForFile(request());

		process.env.APP_NAME = 'later';
		const started = await booting;

		await leaveApplication(started);
		expect(started.asked.input.APP_NAME).toBe('requested');
		expect(started.environment.APP_NAME).toBe('requested');
	} finally {
		restoreEnvVar('APP_NAME', before);
	}
});

test('the same request is answered with the kept application, another one with its own', async () => {
	const options = request();

	const phase = ({ booted }: Awaited<ReturnType<typeof applicationForFile>>) =>
		booted.application.state.phase;

	const first = await applicationForFile(options);

	await leaveApplication(first);

	expect(await applicationForFile({ ...options })).toBe(first);

	await leaveApplication(first);
	expect(phase(first)).toBe('ready');

	const other = await applicationForFile({
		...options,
		environment: { ...options.environment, APP_NAME: 'other' },
	});

	expect(other).not.toBe(first);
	expect(phase(first)).toBe('stopped');

	await other.booted.application.stop();
	await leaveApplication(other);

	const last = await applicationForFile(options);

	expect(last).not.toBe(other);
	await leaveApplication(last);
	expect(phase(last)).toBe('ready');
});
