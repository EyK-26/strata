import { afterEach } from 'bun:test';

/**
 * Bun keeps `process.exitCode = 1` when a test later assigns `undefined`, so the runner
 * exits 1 with no failing test. Fail the test that leaves an exit code behind instead.
 */
afterEach(() => {
	const leaked = process.exitCode;

	if (leaked === undefined || leaked === 0) {
		return;
	}

	process.exitCode = 0;
	throw new Error(
		`The test left process.exitCode = ${String(leaked)}. Restore it with \`process.exitCode = previous ?? 0\`.`,
	);
});
