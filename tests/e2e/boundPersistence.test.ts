import assert from 'node:assert/strict';
import { join } from 'node:path';

import { redisTest } from '../helpers/infrastructure';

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

redisTest(
	'bound persistence executes isolated command and HTTP composition',
	async () => {
		const report = await consume('boundPersistenceConsumer.ts');

		for (const key of [
			'canonicalClasses',
			'packedQueueHandoff',
			'privateStateBind',
			'definitionIsolation',
			'actualCommandAndHttp',
			'overlappingHttpAndAppSecrets',
		]) {
			assert.equal(report[key], true);
		}
	},
	90000,
);
