import { expect, test } from 'bun:test';
import { join } from 'node:path';

const profiles = [
	{ name: 'api-token-list-denied-by-policy', flags: ['--auth=token', '--list-grant-only'] },
	{
		name: 'cookie-with-web-list-denied-by-policy',
		flags: ['--auth=cookie', '--with-web', '--list-grant-only'],
	},
	{ name: 'cookie-with-web-scoped-crud', flags: ['--auth=cookie', '--with-web', '--crud'] },
	{ name: 'api-token-scoped-crud', flags: ['--auth=token', '--crud'] },
	{ name: 'api-token-redis', flags: ['--auth=token', '--redis'] },
	{
		name: 'cookie-token-with-web-default',
		flags: ['--auth=cookie-token', '--with-web', '--untouched'],
	},
	...['cookie', 'token', 'cookie-token'].map((auth) => ({
		name: auth,
		flags: [`--auth=${auth}`, ...(auth === 'cookie' ? ['--dev'] : [])],
	})),
	{
		name: 'cookie-redis-smtp-security-extras',
		flags: ['--auth=cookie', '--redis', '--dev'],
	},
	{ name: 'token-with-web-scoped-crud', flags: ['--auth=cookie-token', '--with-web', '--crud'] },
	{
		name: 'cookie-custom-prefix-with-web',
		flags: ['--auth=cookie', '--with-web', '--api-prefix=/backend/v2', '--dev'],
	},
	{
		name: 'cookie-redis-with-web',
		flags: ['--auth=cookie', '--redis', '--with-web', '--dev'],
	},
	{
		name: 'token-redis-with-web-scoped-crud',
		flags: ['--auth=cookie-token', '--redis', '--with-web', '--crud'],
	},
	{ name: 'cookie-typed-handlers', flags: ['--auth=cookie', '--typed-handlers'] },
	{
		name: 'token-typed-handlers-with-web-scoped-crud',
		flags: ['--auth=cookie-token', '--with-web', '--crud', '--typed-handlers'],
	},
	{
		name: 'cookie-typed-handlers-custom-prefix',
		flags: ['--auth=cookie', '--with-web', '--api-prefix=/backend/v2', '--typed-handlers'],
	},
];

for (const profile of profiles) {
	test(`installed make:module ${profile.name}: boot, API-only OpenAPI and module authorization`, async () => {
		const child = Bun.spawn(
			[
				process.execPath,
				join(import.meta.dir, '../../scripts/verify-starter-module.ts'),
				...profile.flags,
			],
			{
				cwd: join(import.meta.dir, '../..'),
				env: process.env,
				stdout: 'inherit',
				stderr: 'inherit',
				timeout: 120000,
				killSignal: 'SIGTERM',
			},
		);

		expect(await child.exited).toBe(0);
	}, 130000);
}
