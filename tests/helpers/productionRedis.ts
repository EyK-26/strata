import assert from 'node:assert/strict';

import { $ } from 'bun';

import { removeOwnedDockerContainers } from './ownedDockerContainers';

/** Use real, per-run credentials without changing the shared development service. */
export async function withProductionRedis<T>(
	work: (env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
	const name = `strata-qualification-redis-${crypto.randomUUID()}`;

	const password = crypto.randomUUID();

	const run = async (args: string[]) => (await $`${args}`.quiet().text()).trim();

	const image = await run(['docker', 'compose', 'config', '--images', 'redis']);

	assert.match(image, /^\S+$/);
	try {
		await run([
			'docker',
			'run',
			'--name',
			name,
			'-d',
			'-p',
			'127.0.0.1::6379',
			image,
			'redis-server',
			'--requirepass',
			password,
		]);
		const address = await run(['docker', 'port', name, '6379/tcp']);

		assert.match(address, /^127\.0\.0\.1:\d+$/);
		const ping = ['docker', 'exec', '-e', `REDISCLI_AUTH=${password}`, name, 'redis-cli', 'ping'];

		// docker run only confirms container startup. Wait for authenticated readiness.
		const deadline = performance.now() + 5000;

		while (true) {
			const pong = await run(ping).catch(() => undefined);

			if (pong === 'PONG') {
				break;
			}

			assert.ok(performance.now() < deadline, 'Redis did not accept the fixture credentials.');
			await Bun.sleep(50);
		}

		return await work({ ...process.env, REDIS_URL: `redis://:${password}@${address}` });
	} finally {
		await removeOwnedDockerContainers(run, [name]);
	}
}
