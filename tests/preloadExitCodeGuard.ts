import { afterAll, afterEach } from 'bun:test';

/** Exit code a test helper sets on SIGTERM so the cancelled run ends as terminated. */
const TERMINATED = 143;

/**
 * Bun keeps `process.exitCode = 1` when a test later assigns `undefined`, so the runner
 * exits 1 with no failing test. Fail the test, or the file's `afterAll` hooks, that leave an
 * exit code behind instead.
 */
function assertNoLeakedExitCode(): void {
	const leaked = process.exitCode;

	if (leaked === undefined || leaked === 0 || leaked === TERMINATED) {
		return;
	}

	process.exitCode = 0;
	throw new Error(
		`The test left process.exitCode = ${String(leaked)}. Restore it with \`process.exitCode = previous ?? 0\`.`,
	);
}

afterEach(assertNoLeakedExitCode);
afterAll(assertNoLeakedExitCode);
