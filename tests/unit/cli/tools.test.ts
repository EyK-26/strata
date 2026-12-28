import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { down as runDown, up as runUp } from '#cli/commands/maintenance';
import { run as runSeed } from '#cli/commands/seed';
import { run as runTests } from '#cli/commands/test';
import { run as runTinker } from '#cli/commands/tinker';
import type { StrataAppConfig } from '#cli/types';

import { commandInput } from '../../helpers/commandLine';
import { writeFakeApplication } from '../../helpers/fakeApplication';

const env = { APP_ENV: 'local' };

const up = (app: StrataAppConfig) => runUp(app);

const down = (app: StrataAppConfig, ...argv: string[]) =>
	runDown(app, commandInput('down', argv, {}));

const seed = (app: StrataAppConfig, ...argv: string[]) =>
	runSeed(app, commandInput('db:seed', argv, env));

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
export function boot(){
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

	down(app, '--retry=32');
	down(app);
	expect(await Bun.file(file).json()).toEqual({ retryAfter: 32 });
	up(app);
	up(app);
	expect(await Bun.file(file).exists()).toBeFalse();
	expect(() => down(app, '--retry=86401')).toThrow('seconds');
	expect(() => down(app, '--retry=-1')).toThrow('seconds');
	await symlink(app.seed, file);
	expect(() => up(app)).toThrow('regular');
	await rm(dir, { recursive: true });
	await symlink(root, dir);
	expect(() => down(app)).toThrow('symbolic link');
});

test('a seed gets the workspace it is asked to run in', async () => {
	await using fixtureApp = await fixture(true);

	const { app, trace } = fixtureApp;

	await seed(app, 'Sales/demo', '--tenant=14');
	expect(await trace()).toBe('14|disposed');
	await expect(seed(app, 'Sales/demo', '--tenant=0')).rejects.toThrow('--tenant');
});

test('seed uses the application entry by default and rejects unsafe named paths', async () => {
	await using fixtureApp = await fixture();

	const { app, dir, trace } = fixtureApp;

	await expect(seed(app, '')).rejects.toThrow('one nonempty');
	await expect(trace()).rejects.toThrow('ENOENT');
	await seed(app);
	expect(await trace()).toBe('local|disposed');
	await expect(seed(app, '../escape')).rejects.toThrow('relative name');
	const copy = join(dir, 'CopySeeder.ts');

	await symlink(app.seed, copy);
	await expect(seed(app, 'Sales/Copy')).rejects.toThrow('symbolic');
	await unlink(copy);
	await writeFile(copy, 'export default 5');
	await expect(seed(app, 'Sales/Copy')).rejects.toThrow('default export');
});

test('production and unknown environments fail closed', async () => {
	await using fixtureApp = await fixture();

	const { app } = fixtureApp;

	for (const [name, run] of [
		['test', runTests],
		['db:seed', runSeed],
		['tinker', runTinker],
	] as const) {
		for (const environment of [{}, { ...env, NODE_ENV: 'production' }]) {
			await expect(run(app, commandInput(name, [], environment))).rejects.toThrow('disabled');
		}
	}
});

test('test --database validates the target before spawning and retains the Bun exit status', async () => {
	await using fixtureApp = await fixture(true);

	const { app } = fixtureApp;

	const args = ['--database', 'Product', '--coverage'];

	const testUrl = 'postgres://tester@localhost:5432/widget_test';

	const target = { ...env, TEST_DATABASE_URL: testUrl };

	const test = (environment: Record<string, string>, launch?: Parameters<typeof runTests>[2]) =>
		runTests(app, commandInput('test', args, environment), launch);

	await expect(test(target)).rejects.toThrow('TEST_OPERATIONS_DATABASE_URL');
	const configured = { ...target, TEST_OPERATIONS_DATABASE_URL: testUrl };

	await expect(test({ ...configured, DATABASE_URL: testUrl })).rejects.toThrow('database');
	const exitCode = process.exitCode;

	try {
		await test(configured, async (selected, argv) => {
			expect(selected).toBe(app);
			expect(argv.filter((arg) => !arg.startsWith('--reporter'))).toEqual([
				'test',
				'--timeout=30000',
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
