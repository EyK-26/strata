import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { writeFakeApplication } from '../../helpers/fakeApplication';
import { unusedPort } from '../../helpers/freePort.ts';

const cli = join(import.meta.dir, '../../../packages/strata-framework/cli/cli.ts');

for (const command of ['dev', 'start']) {
	for (const migrate of [false, true]) {
		test(`${command}${migrate ? ' --migrate' : ''} migrates only on request`, async () => {
			const root = await mkdtemp(join(tmpdir(), 'cli-migration-opt-in-'));

			let child: Bun.Subprocess<'ignore', 'pipe', 'pipe'> | undefined;

			let observation: Promise<[number, string, string]> | undefined;

			try {
				await writeFakeApplication(root, 'commands.ts');
				await writeFile(
					join(root, 'commands.ts'),
					`
import {appendFile} from 'node:fs/promises';
await appendFile('events', 'import\\n');
export const migrations = {
  async migrate(){await appendFile('events','migrate\\n');},
  async rollback(){return 0;},
  async status(){return [];},
  async fresh(){},
};
`,
				);
				await writeFile(
					join(root, 'server.ts'),
					`
import {appendFile} from 'node:fs/promises';
const timer=setInterval(()=>{},1000);
process.on('SIGTERM',()=>{clearInterval(timer);process.exit(0);});
await appendFile('events','server\\n');
await Bun.write('ready','ready');
`,
				);
				child = Bun.spawn(
					[process.execPath, '--no-env-file', cli, command, ...(migrate ? ['--migrate'] : [])],
					{
						cwd: root,
						env: { ...process.env, PORT: String(unusedPort()) },
						stdin: 'ignore',
						stdout: 'pipe',
						stderr: 'pipe',
						timeout: 8000,
						killSignal: 'SIGKILL',
					},
				);
				observation = Promise.all([
					child.exited,
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				const deadline = Date.now() + 5000;

				while (!(await Bun.file(join(root, 'ready')).exists()) && Date.now() < deadline) {
					if (child.exitCode !== null) {
						break;
					}

					await Bun.sleep(10);
				}

				expect(await Bun.file(join(root, 'ready')).exists()).toBe(true);
				expect((await readFile(join(root, 'events'), 'utf8')).trim().split('\n')).toEqual(
					migrate ? ['import', 'migrate', 'import', 'server'] : ['import', 'server'],
				);
				child.kill('SIGTERM');
				const [exit] = await observation;

				expect(exit).toBe(0);
			} finally {
				if (child?.exitCode === null && child.signalCode === null) {
					child.kill('SIGKILL');
				}

				await observation;
				await rm(root, { recursive: true, force: true });
			}
		});
	}
}
