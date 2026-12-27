import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { writeSourceTsconfig } from '../helpers/sourceTsconfig';

const repository = resolve(import.meta.dir, '../..');

const PEPPER = 'pepper-that-must-not-be-printed-0123456789';

test('a command that fails while running prints no secret of the environment', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-command-redaction-'));

	try {
		await mkdir(join(root, 'src/commands'), { recursive: true });
		await writeSourceTsconfig(join(root, 'tsconfig.json'));
		await writeFile(
			join(root, 'src/app.ts'),
			`import { defineApplication } from ${JSON.stringify(join(repository, 'src/bootstrap/application/definition.ts'))};
export default defineApplication({ name: 'leaking' });
`,
		);
		await writeFile(
			join(root, 'src/commands/leak.ts'),
			`export default {
	name: 'leak',
	description: 'Fails',
	run() {
		throw new Error('cannot sign with ' + process.env.TOKEN_HASH_PEPPER);
	},
};
`,
		);

		const run = Bun.spawnSync(
			[process.execPath, join(repository, 'packages/strata-framework/cli/cli.ts'), 'leak'],
			{
				cwd: root,
				env: {
					PATH: process.env.PATH,
					APP_ENV: 'local',
					APP_DATABASE_URL: process.env.MIGRATION_DATABASE_URL,
					TOKEN_HASH_PEPPER: PEPPER,
					KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
				},
			},
		);

		const output = `${run.stdout}${run.stderr}`;

		expect(run.exitCode).toBe(1);
		expect(output).toContain('cannot sign with [redacted]');
		expect(output).not.toContain(PEPPER);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}, 30_000);
