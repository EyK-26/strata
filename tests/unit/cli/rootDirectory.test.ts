import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { writeFakeApplication } from '../../helpers/fakeApplication';

const cli = join(import.meta.dir, '../../../packages/strata-framework/cli/cli.ts');

test('run below the application root works in the root, with its .env', async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'strata-cwd-')));

	try {
		await writeFakeApplication(root);
		await writeFile(join(root, '.env'), 'FROM_ROOT=yes\n');
		await writeFile(
			join(root, 'where.ts'),
			'console.log(JSON.stringify([process.cwd(), process.env.FROM_ROOT]));\n',
		);
		await mkdir(join(root, 'src/nested'), { recursive: true });

		const { FROM_ROOT: _unset, ...env } = process.env;

		const result = Bun.spawnSync([process.execPath, cli, 'run', 'where.ts'], {
			cwd: join(root, 'src/nested'),
			env,
			stdout: 'pipe',
			stderr: 'pipe',
		});

		expect(result.stderr.toString()).toBe('');
		expect(JSON.parse(result.stdout.toString())).toEqual([root, 'yes']);
		expect(result.exitCode).toBe(0);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
