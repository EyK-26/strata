import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cliCommands } from '../../../packages/strata-cli/src/commandDefinitions';
import { runTool } from '../../../packages/strata-cli/src/commands/tools';

import { writeFakeApplication } from './fakeApplication';

const env = { APP_ENV: 'local' };

async function fixture(rls = false) {
	const root = await mkdtemp(join(tmpdir(), 'strata-tools-'));

	const application = join(root, 'src/app.ts');

	const seed = join(root, 'seed.ts');

	const trace = join(root, 'trace');

	const dir = join(root, 'src/db/seeders/Sales');

	await mkdir(dir, { recursive: true });
	await writeFile(
		join(root, 'application.ts'),
		`
import{appendFileSync}from 'node:fs';
export function createApp(){
return {
config:{name:'release'},
context:{dispose:()=>appendFileSync(${JSON.stringify(trace)},'|disposed')},
seed:(run,{workspaceId})=>run({database:workspaceId??'base',environment:{APP_ENV:'local'}})
};
}`,
	);
	await writeFakeApplication(root, 'application.ts', `tenancy: "${rls ? 'rls' : 'none'}"`);
	await writeFile(
		seed,
		`export default function seed({environment}){return Bun.write(${JSON.stringify(trace)},environment.APP_ENV)}`,
	);
	await writeFile(
		join(dir, 'DemoSeeder.ts'),
		`export default function seed({database}){return Bun.write(${JSON.stringify(trace)},String(database))}`,
	);

	return {
		root,
		app: { root, application, seed },
		trace: () => readFile(trace, 'utf8'),
		dir,
		async [Symbol.asyncDispose]() {
			await rm(root, { force: true, recursive: true });
		},
	};
}

test('down and up preserve the first complete marker and reject links', async () => {
	await using fixtureApp = await fixture();

	const { app, root } = fixtureApp;

	const dir = join(root, '.strata');

	const file = join(dir, 'maintenance.json');

	const commands = cliCommands(app);

	const down = await commands.down?.();

	if (!down) {
		throw new Error('down unavailable');
	}

	await down('--retry=32');
	await down();
	expect(await Bun.file(file).json()).toEqual({ retryAfter: 32 });
	await runTool('up', app, [], {});
	await runTool('up', app, [], {});
	expect(await Bun.file(file).exists()).toBeFalse();
	await expect(down('--retry=86401')).rejects.toThrow('seconds');
	await expect(down('--retry=-1')).rejects.toThrow('seconds');
	await symlink(app.seed, file);
	await expect(runTool('up', app, [], {})).rejects.toThrow('regular');
	await rm(dir, { recursive: true });
	await symlink(root, dir);
	await expect(down()).rejects.toThrow('symbolic link');
});

test('a seed gets the workspace it is asked to run in', async () => {
	await using fixtureApp = await fixture(true);

	const { app, trace } = fixtureApp;

	await runTool('db:seed', app, ['Sales/demo', '--tenant=14'], env);
	expect(await trace()).toBe('14|disposed');
	await expect(runTool('db:seed', app, ['Sales/demo', '--tenant=0'], env)).rejects.toThrow(
		'--tenant',
	);
});

test('seed uses the application entry by default and rejects unsafe named paths', async () => {
	await using fixtureApp = await fixture();

	const { app, dir, trace } = fixtureApp;

	await expect(runTool('db:seed', app, ['Sales/Demo', 'other'], env)).rejects.toThrow(
		'one nonempty',
	);
	await expect(runTool('db:seed', app, [''], env)).rejects.toThrow('one nonempty');
	await expect(trace()).rejects.toThrow('ENOENT');
	await runTool('db:seed', app, [], env);
	expect(await trace()).toBe('local|disposed');
	await expect(runTool('db:seed', app, ['../escape'], env)).rejects.toThrow('relative name');
	const copy = join(dir, 'CopySeeder.ts');

	await symlink(app.seed, copy);
	await expect(runTool('db:seed', app, ['Sales/Copy'], env)).rejects.toThrow('symbolic');
	await unlink(copy);
	await writeFile(copy, 'export default 5');
	await expect(runTool('db:seed', app, ['Sales/Copy'], env)).rejects.toThrow('default export');
});

test('production and unknown environments fail closed', async () => {
	for (const name of ['test', 'db:seed', 'tinker'] as const) {
		await expect(runTool(name, { root: '/' }, [], {})).rejects.toThrow('disabled');
		await expect(
			runTool(name, { root: '/' }, [], { ...env, NODE_ENV: 'production' }),
		).rejects.toThrow('disabled');
	}
});

test('test --database validates the target before spawning and retains the Bun exit status', async () => {
	await using fixtureApp = await fixture(true);

	const { app } = fixtureApp;

	const args = ['--database', 'Product', '--coverage'];

	const testUrl = 'postgres://tester@localhost:5432/widget_test';

	const target = { ...env, TEST_DATABASE_URL: testUrl };

	await expect(runTool('test', app, args, target)).rejects.toThrow('TEST_OPERATIONS_DATABASE_URL');
	const configured = { ...target, TEST_OPERATIONS_DATABASE_URL: testUrl };

	await expect(
		runTool('test', app, args, { ...configured, DATABASE_URL: testUrl }),
	).rejects.toThrow('database');
	const exitCode = process.exitCode;

	try {
		await runTool('test', app, args, configured, async (selected, argv) => {
			expect(selected).toBe(app);
			expect(argv.filter((arg) => !arg.startsWith('--reporter'))).toEqual([
				'test',
				'Product',
				'--coverage',
			]);

			return 3;
		});
		expect(process.exitCode).toBe(3);
	} finally {
		process.exitCode = exitCode ?? 0;
	}
});
