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

test('managed services, execution resources and tasks are acquired and released in order', async () => {
	const report = await consume('applicationServicesConsumer.ts');

	assert.equal(report.managedOpens, 1);
	assert.deepEqual(report.managedLifecycle, ['open', 'stop', 'drain', 'flush', 'close']);
	assert.equal(report.executionFactories, 2);
	assert.equal(report.executionResourceOpens, 2);
	assert.deepEqual(report.executionResourceEvents, ['open', 'close', 'open', 'close']);
	assert.equal(report.joinedTasks, 2);
	assert.deepEqual(report.taskResourceEvents, [
		'root.open',
		'child.open',
		'child.close',
		'root.close',
	]);
	assert.equal(report.expiredResolver, true);
}, 90000);
