#!/usr/bin/env bun
/**
 * Packs the framework once, then runs every file under `tests/e2e` side by side, as
 * scripts/run-tests.ts does, and after them the files of `tests/e2e/serial` one at a time.
 *
 * Arguments are test files, to run only those, and options of `bun test` in the `--name=value`
 * form, such as `--shard=1/2`.
 */
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

import { prepareCandidatePackages } from './candidate-packages';
import { parallelTestArguments } from './run-tests';

const ROOT = resolve(import.meta.dir, '..');

/** For a file that cannot run beside others, such as one that builds a container image. */
const SERIAL = 'tests/e2e/serial';

const args = process.argv.slice(2);

const options = args.filter((arg) => arg.startsWith('-'));

const files = args.filter((arg) => !arg.startsWith('-')).map((file) => resolve(file));

// Bun passes over a name that matches no file as long as another one does.
const missing = files.filter((file) => !existsSync(file));

if (missing.length) {
	console.error(`No such test file: ${missing.join(', ')}`);
	process.exit(1);
}

const runs = files.length
	? [[...parallelTestArguments(options), ...files.map((file) => `./${relative(ROOT, file)}`)]]
	: [
			[...parallelTestArguments(options), `--path-ignore-patterns=${SERIAL}/**`, './tests/e2e'],
			// Stopping the runner stops the test run and what it started.
			['--no-orphans', `./${SERIAL}`],
		];

const packages = await mkdtemp(join(tmpdir(), 'strata-e2e-packages-'));

try {
	await prepareCandidatePackages(packages);

	for (const run of runs) {
		// Without --parallel, a limit set in a preload holds for the first file only.
		const { exitCode } = Bun.spawnSync(
			[process.execPath, 'test', '--timeout=120000', ...run, ...options],
			{
				cwd: ROOT,
				env: { ...process.env, STRATA_TEST_PACKAGE_DIR: packages },
				stdio: ['inherit', 'inherit', 'inherit'],
			},
		);

		// Every run is attempted. A signalled child has no exit code and must not read as success.
		if (exitCode !== 0) {
			process.exitCode = 1;
		}
	}
} finally {
	await rm(packages, { recursive: true, force: true });
}
