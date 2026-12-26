import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

const root = join(import.meta.dir, '../..');

/** The last line the consumer prints, which is its report. */
async function consume(fixture: string, ...args: string[]) {
	const child = Bun.spawn([process.execPath, `tests/fixtures/${fixture}`, ...args], {
		cwd: root,
		env: process.env,
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 60000,
	});

	const [stdout, stderr, exit] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);

	assert.equal(exit, 0, `${fixture} failed (${exit})\n${stdout}\n${stderr}`);

	return JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
}

test('explicit database sessions keep native PostgreSQL semantics', async () => {
	const report = await consume('databaseSessionConsumer.ts');

	assert.equal(report.neutralConstraintHttpMapping, true);
	assert.equal(report.namedIsolation, true);
	assert.equal(report.transaction, true);
	assert.equal(report.staleAuthorityRejected, true);
	assert.deepEqual(
		report.postgresMetrics,
		(process.env.M3A_PG_RUNTIME_URL ??
			process.env.RLS_TEST_DATABASE_URL ??
			process.env.APP_DATABASE_URL)
			? { status: 'passed', acquired: 1 }
			: { status: 'omitted-no-runtime-url' },
	);
}, 90000);
