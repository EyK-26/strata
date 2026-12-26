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

test('cache bindings own loaders, honor overrides and hand off between executions', async () => {
	const report = await consume('applicationCacheConsumer.ts');

	assert.equal(report.operationIdentity, true);
	assert.equal(report.canonicalBindings, true);
	assert.equal(report.actualLoaderJoined, true);
	assert.equal(report.handoff.sourceResult, 'request-result');
	assert.deepEqual(report.handoff.jobOutcome, { ok: true, value: 'job-result' });
	assert.equal(report.handoff.freshExecution, true);
	assert.deepEqual(report.handoff.actor, { kind: 'system', policy: 'packed-handoff' });
	assert.deepEqual(report.handoff.tenant, { id: 22 });
	assert.equal(report.handoff.targetValueBefore, 41);
	assert.equal(report.handoff.targetValueAfter, 41);
	assert.equal(report.handoff.capturedHandleUse, 'alive:job');
	assert.deepEqual(report.handoff.lifecycle, [
		'request.open',
		'job.open',
		'request.body.end',
		'request.close',
		'job.body.end',
		'job.close',
	]);
}, 90000);
