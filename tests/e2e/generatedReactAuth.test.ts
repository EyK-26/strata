import { expect, test } from 'bun:test';
import { join } from 'node:path';

function scenario(frontend: string, auth: string, extra: string[] = []) {
	test(`generated ${frontend}/${auth}${extra.join('/')} preserves React forms and sessions`, async () => {
		const child = Bun.spawn(
			[
				process.execPath,
				'scripts/verify-starter-react-auth.ts',
				`--frontend=${frontend}`,
				`--auth=${auth}`,
				...extra,
			],
			{
				cwd: join(import.meta.dir, '../..'),
				stdout: 'inherit',
				stderr: 'inherit',
				timeout: 150000,
				killSignal: 'SIGTERM',
			},
		);

		expect(await child.exited).toBe(0);
	}, 160000);
}

// A second factor without workspaces and with them, and workspaces without one.
scenario('react', 'cookie', ['--mfa']);
scenario('react', 'cookie-token', ['--workspaces']);
// A signed-in account without membership can register, set up MFA and sign out.
scenario('react', 'cookie', ['--workspaces', '--mfa']);
