import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { cliCommands } from '../../../packages/strata-cli/src/commandDefinitions';
import { runTool } from '../../../packages/strata-cli/src/commands/tools';

const env = { APP_ENV: 'local' };

async function fixture(rls = false) {
	const root = await mkdtemp(join(tmpdir(), 'strata-tools-'));

	const application = join(root, 'application.ts');

	const seed = join(root, 'seed.ts');

	const trace = join(root, 'trace');

	const dir = join(root, 'src/db/seeders/Sales');

	await mkdir(dir, { recursive: true });
	await mkdir(join(root, 'src/config'));
	await writeFile(
		join(root, 'src/config/app.ts'),
		`export default {tenancy:'${rls ? 'rls' : 'none'}'};`,
	);
	await writeFile(
		application,
		`
import{appendFileSync}from 'node:fs';
export function createApp(){
return {
config:{name:'release'},
context:{dispose:()=>appendFileSync(${JSON.stringify(trace)},'|disposed')},
invoke:({tenant},fn)=>fn({database:'base',policy:{run:(_database,{tenantId},work)=>work(tenantId)}})
};
}`,
	);
	await writeFile(
		seed,
		`export function seed({APP_ENV}){return Bun.write(${JSON.stringify(trace)},APP_ENV)}`,
	);
	await writeFile(
		join(dir, 'DemoSeeder.ts'),
		`export function DemoSeeder(selected){return Bun.write(${JSON.stringify(trace)},String(selected))}`,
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

test('named seeders run under their workspace policy, never against a fallback session', async () => {
	for (const rls of [false, true]) {
		await using fixtureApp = await fixture(rls);

		const { app, trace } = fixtureApp;

		const args = ['Sales/demo'];

		await expect(
			runTool('db:seed', app, rls ? args : [...args, '--tenant=14'], env),
		).rejects.toThrow('--tenant');
		await runTool('db:seed', app, rls ? [...args, '--tenant=14'] : args, env);
		expect(await trace()).toBe(`${rls ? '14' : 'base'}|disposed`);
	}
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
	expect(await trace()).toBe('local');
	await expect(runTool('db:seed', app, ['--tenant=7'], env)).rejects.toThrow('named');
	await expect(runTool('db:seed', app, ['../escape'], env)).rejects.toThrow('relative name');
	const copy = join(dir, 'CopySeeder.ts');

	await symlink(app.seed, copy);
	await expect(runTool('db:seed', app, ['Sales/Copy'], env)).rejects.toThrow('symbolic');
	await unlink(copy);
	await writeFile(copy, 'export const CopySeeder=5');
	await expect(runTool('db:seed', app, ['Sales/Copy'], env)).rejects.toThrow('function CopySeeder');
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
			expect(argv).toEqual(['test', 'Product', '--coverage']);

			return 3;
		});
		expect(process.exitCode).toBe(3);
	} finally {
		process.exitCode = exitCode ?? 0;
	}
});

test('tinker exposes scoped helpers and disposes the boot when the operator exits', async () => {
	await using fixtureApp = await fixture(true);

	const { app, trace } = fixtureApp;

	const input = new PassThrough();

	const output = new PassThrough();

	let transcript = '';

	output.on('data', (chunk) => {
		transcript += chunk;

		if (String(chunk) === 'strata> ') {
			process.nextTick(() =>
				input.write(
					transcript === 'strata> '
						? "app.config.name + ':' + typeof withWorkspace + ':' + typeof withDatabase\n"
						: '.exit\n',
				),
			);
		}
	});
	await runTool('tinker', app, [], env, undefined, { input, output, terminal: false });
	expect(transcript).toContain('release:function:function');
	expect(await trace()).toBe('|disposed');
});
