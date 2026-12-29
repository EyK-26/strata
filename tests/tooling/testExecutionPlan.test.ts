import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { candidatePackage } from '../../scripts/candidate-packages';
import { parallelTestArguments, testWorkerCount } from '../../scripts/run-tests';

describe('test execution harness contracts', () => {
	test('the worker count defaults to four and refuses what is not a positive number', () => {
		for (const count of ['1', '2', '4', '16']) {
			expect(testWorkerCount(count)).toBe(Number(count));
		}

		for (const count of ['0', '2x', '', '-1', '1.5']) {
			expect(() => testWorkerCount(count)).toThrow('STRATA_TEST_WORKERS');
		}
	});
	test('a sharded run is split without recorded durations', () => {
		const recorded = (args: string[]) =>
			parallelTestArguments(args).some((arg) => arg.includes('timings'));

		expect(recorded(['--isolate', 'tests/unit'])).toBe(true);
		expect(recorded(['--shard=1/2'])).toBe(false);
		expect(recorded(['--isolate', '--shard', '2/2'])).toBe(false);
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
	});
});

async function withArchive(
	run: (
		directory: string,
		manifest: {
			version: number;
			root: string;
			archive: { file: string; sha256: string; manifestSha256: string };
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
		archive: {
			file: 'framework.tgz',
			sha256: digest(bytes),
			manifestSha256: digest(await readFile(join(root, 'packages/strata-framework/package.json'))),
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

describe('the e2e runner', () => {
	test('a named file that does not exist fails the command, whatever else is named', () => {
		const root = join(import.meta.dir, '../..');

		const result = Bun.spawnSync(
			[
				process.execPath,
				'scripts/run-e2e.ts',
				'tests/e2e/reactPages.test.ts',
				'tests/e2e/missing.test.ts',
			],
			{ cwd: root, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 },
		);

		expect(result.exitCode).toBe(1);
		expect(result.stderr.toString()).toContain('No such test file');
		expect(result.stderr.toString()).toContain('missing.test.ts');
	});
});

describe('run-scoped candidate archives', () => {
	test('reuses the same verified bytes for independent consumers', async () => {
		await withArchive(async (directory) => {
			const first = await candidatePackage(join(directory, 'one'));

			const second = await candidatePackage(join(directory, 'two'));

			expect(first).toBe(join(directory, 'framework.tgz'));
			expect(second).toBe(first);
		});
	});
	test('corrupt archives fail rather than falling back to unverified repacking', async () => {
		await withArchive(async (directory) => {
			await writeFile(join(directory, 'framework.tgz'), 'changed');
			await expect(candidatePackage(directory)).rejects.toThrow('Candidate archive changed');
		});
	});
	test('stale package manifests and another checkout are refused', async () => {
		await withArchive(async (directory, manifest) => {
			manifest.archive.manifestSha256 = 'outdated';
			await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest));
			await expect(candidatePackage(directory)).rejects.toThrow('Package changed');
			manifest.root = join(directory, 'another-checkout');
			await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest));
			await expect(candidatePackage(directory)).rejects.toThrow('another checkout');
		});
	});
});
