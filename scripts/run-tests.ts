#!/usr/bin/env bun
/**
 * `bun test --parallel` with this repository's worker count and recorded file durations:
 * `STRATA_TEST_WORKERS` workers (default 4, `1` runs one file at a time), all against the one
 * PostgreSQL and Redis the environment names. Arguments go to `bun test`.
 *
 * A sharded run neither reads nor records the durations: `bun test` would split by them and keep
 * only the durations of its own shard, so the next shard would be cut from another list and could
 * leave files out. Without them every shard splits by file name.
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

/** `args` are what the caller hands on to `bun test`. */
function parallelTestArguments(args: readonly string[] = []): string[] {
	const sharded = args.some((arg) => arg.startsWith('--shard'));

	return [
		// Stopping the runner stops its workers and what they started.
		'--no-orphans',
		`--parallel=${testWorkerCount()}`,
		...(sharded ? [] : [`--timings=${TEST_TIMINGS}`, '--update-timings']),
	];
}

if (import.meta.main) {
	const args = process.argv.slice(2);

	const { exitCode } = Bun.spawnSync(
		[process.execPath, 'test', ...parallelTestArguments(args), ...args],
		{ stdio: ['inherit', 'inherit', 'inherit'] },
	);

	// A signalled child has no exit code and must not read as success.
	process.exit(exitCode ?? 1);
}

export { parallelTestArguments, testWorkerCount };
