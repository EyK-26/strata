#!/usr/bin/env bun
/**
 * `bun test --parallel` with this repository's worker count and recorded file durations:
 * `STRATA_TEST_WORKERS` workers (default 4, `1` runs one file at a time), all against the one
 * PostgreSQL and Redis the environment names. Arguments go to `bun test`.
 */
import { join } from 'node:path';

/** Per-file durations of earlier runs, so that the slowest files start first. Not committed. */
const TEST_TIMINGS = join(import.meta.dir, '../node_modules/.cache/strata/test-timings.json');

function testWorkerCount(raw = process.env.STRATA_TEST_WORKERS ?? '4'): number {
	if (!/^[1-9]\d*$/.test(raw)) {
		throw new Error(`STRATA_TEST_WORKERS must be a positive whole number, not "${raw}".`);
	}

	return Number(raw);
}

function parallelTestArguments(): string[] {
	return [
		// Stopping the runner stops its workers and what they started.
		'--no-orphans',
		`--parallel=${testWorkerCount()}`,
		`--timings=${TEST_TIMINGS}`,
		'--update-timings',
	];
}

if (import.meta.main) {
	const { exitCode } = Bun.spawnSync(
		[process.execPath, 'test', ...parallelTestArguments(), ...process.argv.slice(2)],
		{ stdio: ['inherit', 'inherit', 'inherit'] },
	);

	// A signalled child has no exit code and must not read as success.
	process.exit(exitCode ?? 1);
}

export { parallelTestArguments, testWorkerCount };
