import { expect, test } from 'bun:test';
import { join } from 'node:path';

const profiles = [
	{ name: 'api-token-denied-by-the-generated-policy', flags: ['--auth=token'] },
	{ name: 'cookie-with-web-scoped-crud', flags: ['--auth=cookie', '--with-web', '--crud'] },
	{ name: 'api-token-redis-scoped-crud', flags: ['--auth=token', '--redis', '--crud'] },
];

for (const profile of profiles) {
	test(`installed make:resource ${profile.name}: boot, API-only OpenAPI and authorization`, async () => {
		const child = Bun.spawn(
			[
				process.execPath,
				join(import.meta.dir, '../../scripts/verify-starter-resource.ts'),
				...profile.flags,
			],
			{
				cwd: join(import.meta.dir, '../..'),
				env: process.env,
				stdout: 'inherit',
				stderr: 'inherit',
				timeout: 110000,
				killSignal: 'SIGTERM',
			},
		);

		expect(await child.exited).toBe(0);
	});
}
