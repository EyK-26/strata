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

test('an application owns real HTTP and command work and ignored late failures', async () => {
	for (const mode of ['serve', 'ignored-failures', 'pending-stop']) {
		assert.equal((await consume('applicationOwnershipConsumer.ts', mode)).mode, mode);
	}
}, 45000);
