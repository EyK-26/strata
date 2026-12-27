import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { candidatePackage } from '../../scripts/candidate-packages';
import {
	assertE2eFilesExecuted,
	e2eTestPlan,
	e2eTestSummary,
	selectE2ePhase,
} from '../../scripts/e2e-test-plan';
import { testWorkerCount } from '../../scripts/run-tests';

describe('test execution harness contracts', () => {
	test('partitions every file once and leaves new/unreviewed files serial', () => {
		const files = [
			'tests/e2e/generatedRuntime.test.ts',
			'tests/e2e/newContract.test.ts',
			'tests/e2e/generatedDocker.test.ts',
		] as const;

		const plan = e2eTestPlan(files);

		expect(plan.parallel).toEqual([files[0]]);
		expect(plan.serial).toEqual(files.slice(1));
		expect([...plan.serial, ...plan.parallel].sort()).toEqual([...files].sort());
	});
	test('implicit child environments and cluster-role rotation remain serial', () => {
		const files = [
			'formMultiplicity',
			'generatedOutbox',
			'generatedReactAuth',
			'mailDriverExtension',
			'modelGenerator',
			'postgresRuntimeGrants',
			'viewGenerator',
		].map((name) => `tests/e2e/${name}.test.ts`);

		const plan = e2eTestPlan(files);

		expect(plan.serial).toEqual(files);
		expect(plan.parallel).toEqual([]);
	});
	test('rejects duplicate and missing discovery rather than silently dropping files', () => {
		expect(() => e2eTestPlan([])).toThrow();
		expect(() => e2eTestPlan(['tests/e2e/example.test.ts', 'tests/e2e/example.test.ts'])).toThrow();
	});
	test('requires native execution reports, rejecting missing and duplicate suites/cases', () => {
		const file = 'tests/e2e/example.test.ts';

		const suite = `<testsuite file="${file}" tests="1" assertions="1" failures="0" skipped="0"><testcase name="a" /></testsuite>`;

		const report = (body: string, tests = 1) =>
			`<testsuites tests="${tests}" assertions="${tests}" failures="0" skipped="0">${body}</testsuites>`;

		expect(() => assertE2eFilesExecuted(report(suite), [file])).not.toThrow();
		expect(() => assertE2eFilesExecuted(report('', 0), [file])).toThrow();
		expect(() => assertE2eFilesExecuted(report(suite + suite, 2), [file])).toThrow();
		expect(() =>
			assertE2eFilesExecuted(report(suite.replace('<testcase name="a" />', '')), [file]),
		).toThrow();
		const duplicate = suite
			.replace('tests="1" assertions="1"', 'tests="2" assertions="2"')
			.replace('<testcase name="a" />', '<testcase name="a" /><testcase name="a" />');

		expect(() => assertE2eFilesExecuted(report(duplicate, 2), [file])).toThrow();
		const grouped = suite
			.replace('tests="1" assertions="1"', 'tests="2" assertions="2"')
			.replace(
				'</testsuite>',
				`<testsuite name="nested group" tests="1" assertions="1" failures="0" skipped="0"><testcase name="a" /></testsuite></testsuite>`,
			);

		expect(assertE2eFilesExecuted(report(grouped, 2), [file])).toEqual({
			pass: 2,
			fail: 0,
			skip: 0,
			assertions: 2,
		});
	});
	test('aggregates native assertion summaries without treating missing output as a pass', () => {
		expect(e2eTestSummary(' 3 pass\n 0 fail\n 4 expect() calls\n')).toEqual({
			pass: 3,
			fail: 0,
			skip: 0,
			assertions: 4,
		});
		expect(() => e2eTestSummary(' 0 fail\n')).toThrow();
	});
	test('the worker count defaults to four and refuses what is not a positive number', () => {
		for (const count of ['1', '2', '4', '16']) {
			expect(testWorkerCount(count)).toBe(Number(count));
		}

		for (const count of ['0', '2x', '', '-1', '1.5']) {
			expect(() => testWorkerCount(count)).toThrow('STRATA_TEST_WORKERS');
		}
	});
	test('a signal to the test runner stops its workers', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'strata-run-tests-'));

		const names = ['first', 'second'];

		const workers: number[] = [];

		const running = (pid: number) => {
			try {
				process.kill(pid, 0);

				return true;
			} catch {
				return false;
			}
		};

		const until = async (done: () => boolean | Promise<boolean>) => {
			const deadline = Date.now() + 20_000;

			while (!(await done())) {
				expect(Date.now()).toBeLessThan(deadline);
				await Bun.sleep(20);
			}
		};

		try {
			for (const name of names) {
				await writeFile(
					join(directory, `${name}.test.ts`),
					`import { test } from 'bun:test';
					test('waits', async () => {
						await Bun.write('${name}.pid', String(process.pid));
						await Bun.sleep(60_000);
					}, 90_000);`,
				);
			}

			const runner = Bun.spawn(
				[
					process.execPath,
					join(import.meta.dir, '../../scripts/run-tests.ts'),
					...names.map((name) => `./${name}.test.ts`),
				],
				{
					cwd: directory,
					// Without the outer run's variables, which would end the workers on their own.
					env: { PATH: process.env.PATH ?? '', STRATA_TEST_WORKERS: '2' },
					stdout: 'ignore',
					stderr: 'ignore',
				},
			);

			for (const name of names) {
				const file = Bun.file(join(directory, `${name}.pid`));

				await until(async () => (await file.exists()) && Number(await file.text()) > 0);
				workers.push(Number(await file.text()));
			}

			runner.kill('SIGTERM');
			await runner.exited;
			await until(() => !workers.some(running));
		} finally {
			for (const pid of workers.filter(running)) {
				process.kill(pid, 'SIGKILL');
			}

			await rm(directory, { recursive: true, force: true });
		}
	}, 60_000);
});

async function withArchive(
	run: (
		directory: string,
		manifest: {
			version: number;
			root: string;
			archives: Record<string, { file: string; sha256: string; manifestSha256: string }>;
		},
	) => Promise<void>,
) {
	const directory = await mkdtemp(join(tmpdir(), 'strata-archive-contract-'));

	const previous = process.env.STRATA_TEST_PACKAGE_DIR;

	const root = await realpath(join(import.meta.dir, '../..'));

	const digest = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');

	const bytes = new TextEncoder().encode('owned archive contract bytes');

	const manifest = {
		version: 1,
		root,
		archives: {
			package: {
				file: 'framework.tgz',
				sha256: digest(bytes),
				manifestSha256: digest(
					await readFile(join(root, 'packages/strata-framework/package.json')),
				),
			},
		},
	};

	try {
		await writeFile(join(directory, 'framework.tgz'), bytes);
		await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest));
		process.env.STRATA_TEST_PACKAGE_DIR = directory;
		await run(directory, manifest);
	} finally {
		if (previous === undefined) {
			delete process.env.STRATA_TEST_PACKAGE_DIR;
		} else {
			process.env.STRATA_TEST_PACKAGE_DIR = previous;
		}

		await rm(directory, { recursive: true, force: true });
	}
}

describe('run-scoped candidate archives', () => {
	test('reuses the same verified bytes for independent consumers', async () => {
		await withArchive(async (directory) => {
			const first = await candidatePackage('package', join(directory, 'one'));

			const second = await candidatePackage('package', join(directory, 'two'));

			expect(first).toBe(join(directory, 'framework.tgz'));
			expect(second).toBe(first);
		});
	});
	test('corrupt archives fail rather than falling back to unverified repacking', async () => {
		await withArchive(async (directory) => {
			await writeFile(join(directory, 'framework.tgz'), 'changed');
			await expect(candidatePackage('package', directory)).rejects.toThrow(
				'Candidate archive changed',
			);
		});
	});
	test('stale package manifests and another checkout are refused', async () => {
		await withArchive(async (directory, manifest) => {
			const entry = manifest.archives.package;

			expect(entry).toBeDefined();

			if (!entry) {
				throw new Error('Missing owned contract entry');
			}

			entry.manifestSha256 = 'outdated';
			await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest));
			await expect(candidatePackage('package', directory)).rejects.toThrow('Package changed');
			manifest.root = join(directory, 'another-checkout');
			await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest));
			await expect(candidatePackage('package', directory)).rejects.toThrow('another checkout');
		});
	});
});

describe('mandatory E2E CI phases', () => {
	test('the serial and isolated phases execute every real file exactly once', () => {
		const files = Array.from(
			new Bun.Glob('tests/e2e/**/*').scanSync(join(import.meta.dir, '../..')),
		)
			.filter((file) => /(?:\.|_)(?:test|spec)\.[cm]?[jt]sx?$/.test(file))
			.sort();

		const plan = e2eTestPlan(files);

		const selected = [
			selectE2ePhase(plan, ['--phase=serial']),
			selectE2ePhase(plan, ['--phase=parallel']),
		];

		const actual = selected.flatMap((phase) => [...phase.serial, ...phase.parallel]);

		expect(actual.sort()).toEqual(files);
		expect(new Set(actual).size).toBe(files.length);
		expect(selectE2ePhase(plan, [])).toEqual(plan);
		expect(selectE2ePhase(plan, ['--phase=all'])).toEqual(plan);
	});

	test('new serial files stay mandatory and the order does not depend on discovery', () => {
		const serial = ['tests/e2e/z-new.test.ts', 'tests/e2e/a-new.test.ts'];

		const parallel = ['tests/e2e/generatedRuntime.test.ts'];

		const expected = {
			serial: ['tests/e2e/a-new.test.ts', 'tests/e2e/z-new.test.ts'],
			parallel: [],
		};

		expect(selectE2ePhase({ serial, parallel }, ['--phase=serial'])).toEqual(expected);
		expect(selectE2ePhase({ serial: [...serial].reverse(), parallel }, ['--phase=serial'])).toEqual(
			expected,
		);
	});

	test.each([
		'--phase=missing',
		'--unknown',
		'--phase=serial --phase=serial',
		'--phase=serial --phase=parallel',
		'--phase=serial --shard=1/2',
	])('rejects invalid CI phase selection: %s', (flags) => {
		expect(() =>
			selectE2ePhase(
				{
					serial: ['tests/e2e/new.test.ts'],
					parallel: ['tests/e2e/generatedRuntime.test.ts'],
				},
				flags.split(' '),
			),
		).toThrow();
	});

	test('an empty selected phase fails rather than reporting a vacuous pass', () => {
		expect(() =>
			selectE2ePhase(
				{
					serial: ['tests/e2e/new.test.ts'],
					parallel: [],
				},
				['--phase=parallel'],
			),
		).toThrow('Selected E2E phase is empty');
	});
});
