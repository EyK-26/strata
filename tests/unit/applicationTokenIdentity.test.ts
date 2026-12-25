import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

async function mixedConsumer(mode: 'dialect' | 'execution') {
	const repository = join(import.meta.dir, '../..');

	const fixture = join(import.meta.dir, '../fixtures/applicationTokenIdentityMixedConsumer.ts');

	const child = Bun.spawn(
		[process.execPath, '--tsconfig-override', join(repository, 'tsconfig.json'), fixture, mode],
		{
			cwd: repository,
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 10000,
		},
	);

	const [output, errors, exit] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);

	assert.equal(exit, 0, `Mixed source/built ${mode} regression: ${output}\n${errors}`);

	return JSON.parse(output.trim());
}

test('built root compiles PostgreSQL placeholders alongside source aliases', async () => {
	assert.equal((await mixedConsumer('dialect')).dialect, 'pgsql');
});

test('mixed workspace execution uses one canonical context across built root runtime and source', async () => {
	const report = await mixedConsumer('execution');

	assert.equal(report.contextIdentity, true);
	assert.equal(report.eagerFactories, 2);
	assert.equal(report.isolatedContexts, true);
});
