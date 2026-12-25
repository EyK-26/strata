import { afterEach, expect, test } from 'bun:test';
import {
	chmodSync,
	mkdirSync,
	renameSync,
	symlinkSync,
	truncateSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { makeModuleCommand } from '../../../packages/strata-cli/src/scaffold/makeModule';
import { writeScaffoldFiles } from '../../../packages/strata-cli/src/scaffold/scaffoldFile';
import { tableCreationGuard } from '../../../packages/strata-cli/src/scaffold/utils';

import { captureConsole } from './helpers';

const original = process.cwd();

let workspace: string;

afterEach(async () => {
	process.chdir(original);

	if (workspace) {
		await rm(workspace, { recursive: true, force: true });
	}
});

async function setup() {
	workspace = await mkdtemp(join(tmpdir(), 'strata-scaffold-ownership-'));
	process.chdir(workspace);
	await writeFile('collision.txt', 'Application-owned collision');
}

function collideAfter(change: () => void) {
	return writeScaffoldFiles([
		{ segments: ['new', 'clean.txt'], content: 'Owned', label: 'Clean' },
		{ segments: ['new', 'first.txt'], content: 'Generated', label: 'First' },
		{
			get segments() {
				change();

				return ['collision.txt'];
			},
			content: 'Refused',
			label: 'Late',
		},
	]);
}

for (const [name, change, expected] of [
	[
		'replacement with identical bytes',
		() => {
			unlinkSync('new/first.txt');
			writeFileSync('new/first.txt', 'Generated');
		},
		'Generated',
	],
	['in-place edit', () => writeFileSync('new/first.txt', 'Editor changes'), 'Editor changes'],
	['truncation', () => truncateSync('new/first.txt'), ''],
	['permission change', () => chmodSync('new/first.txt', 0o400), 'Generated'],
] as const) {
	test(`rollback preserves a concurrent ${name} and reports incomplete cleanup`, async () => {
		await setup();
		const failure = await collideAfter(change).catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(AggregateError);

		if (!(failure instanceof AggregateError)) {
			throw new Error('Expected incomplete rollback', { cause: failure });
		}

		expect(failure.cause).toBeInstanceOf(Error);
		expect(String(failure.cause)).toContain('Late already exists');
		expect(failure.errors.some((error) => String(error).includes('ownership'))).toBe(true);
		expect(await readFile('new/first.txt', 'utf8')).toBe(expected);
		expect(await readdir('new')).toEqual(['first.txt']);
		expect(await readFile('collision.txt', 'utf8')).toBe('Application-owned collision');
	});
}

test('rollback preserves output symlinks and never touches their targets', async () => {
	await setup();
	await writeFile('unrelated.txt', 'Application-owned target');
	await expect(
		collideAfter(() => {
			unlinkSync('new/first.txt');
			symlinkSync('../unrelated.txt', 'new/first.txt');
		}),
	).rejects.toThrow('changed files were preserved');
	expect(await readFile('new/first.txt', 'utf8')).toBe('Application-owned target');
	expect(await readFile('unrelated.txt', 'utf8')).toBe('Application-owned target');
});

test('rollback refuses a replaced parent directory and preserves both trees', async () => {
	await setup();
	await expect(
		collideAfter(() => {
			renameSync('new', 'saved');
			mkdirSync('new');
			writeFileSync('new/first.txt', 'Concurrent file');
		}),
	).rejects.toThrow('changed files were preserved');
	expect(await readFile('new/first.txt', 'utf8')).toBe('Concurrent file');
	expect(await readFile('saved/first.txt', 'utf8')).toBe('Generated');
	expect(await readFile('saved/clean.txt', 'utf8')).toBe('Owned');
});

test('rollback does not follow a replaced parent symlink', async () => {
	await setup();
	await mkdir('other');
	await writeFile('other/first.txt', 'Unrelated');
	await expect(
		collideAfter(() => {
			renameSync('new', 'saved');
			symlinkSync('other', 'new');
		}),
	).rejects.toThrow('changed files were preserved');
	expect(await readFile('other/first.txt', 'utf8')).toBe('Unrelated');
	expect(await readFile('saved/first.txt', 'utf8')).toBe('Generated');
});

test('rollback tolerates removed files, preserves concurrent directory additions and allows retry', async () => {
	await setup();
	const failure = await collideAfter(() => {
		unlinkSync('new/first.txt');
		writeFileSync('new/concurrent.txt', 'Concurrent addition');
	}).catch((error: unknown) => error);

	expect(failure).toBeInstanceOf(Error);
	expect(failure).not.toBeInstanceOf(AggregateError);
	expect(String(failure)).toContain('Late already exists');
	expect(await readdir('new')).toEqual(['concurrent.txt']);
	await rm('collision.txt');
	await collideAfter(() => {});
	expect(await readFile('new/concurrent.txt', 'utf8')).toBe('Concurrent addition');
	expect(await readFile('new/first.txt', 'utf8')).toBe('Generated');
});

test('a concurrent create migration rolls back only the losing maker and its model', async () => {
	await setup();
	const directory = 'src/db/migrations';

	const name = '29900102030406_create_tasks';

	const check = tableCreationGuard('tasks', name);

	const other = join(directory, '29900102030405_create_tasks.ts');

	await mkdir(directory, { recursive: true });
	await expect(
		writeScaffoldFiles(
			[
				{ segments: ['src', 'models', 'Task.ts'], content: 'export class Task {}', label: 'Model' },
				{
					segments: [...directory.split('/'), `${name}.ts`],
					content: 'export default {};',
					label: 'Migration',
				},
			],
			() => {
				check();
				// Commit another maker's migration between preflight and this batch's final check.
				writeFileSync(other, '// Concurrent migration', { flag: 'wx' });
			},
		),
	).rejects.toThrow('29900102030405_create_tasks.ts');
	expect(await readdir(directory)).toEqual(['29900102030405_create_tasks.ts']);
	expect(await readFile(other, 'utf8')).toBe('// Concurrent migration');
	expect(await readdir('src')).toEqual(['db']);
});

test.skipIf(process.platform === 'win32')(
	'migration checks refuse symlinked directories and files',
	async () => {
		await setup();
		await mkdir('outside');
		symlinkSync('outside', 'src');
		const check = tableCreationGuard('tasks', '29900102030406_create_tasks');

		expect(check).toThrow('symbolic link');
		unlinkSync('src');
		await mkdir('src/db/migrations', { recursive: true });
		symlinkSync(join(workspace, 'collision.txt'), 'src/db/migrations/0003_create_tasks.ts');
		expect(check).toThrow('regular migration file');
		expect(await readFile('collision.txt', 'utf8')).toBe('Application-owned collision');
	},
);

test('RLS migration failure rolls back only new output, reports no success and permits retry', async () => {
	await setup();
	await mkdir('src/config', { recursive: true });
	await writeFile('src/app.ts', 'export default { auth: {}, tenancy: "rls" };\n');
	await mkdir('src/db', { recursive: true });
	await writeFile('src/db/migrations', 'Application-owned file');
	const output = captureConsole();

	try {
		await expect(makeModuleCommand('Ticket', '--rls')).rejects.toThrow('not a directory');
		expect(output.logs).toEqual([]);
		expect((await readdir('src')).sort()).toEqual(['app.ts', 'config', 'db']);
		expect(await readFile('src/db/migrations', 'utf8')).toBe('Application-owned file');
		await rm('src/db/migrations');
		await mkdir('src/db/migrations');
		await writeFile('src/db/migrations/29900102030405_existing.ts', '// Existing migration\n');
		await makeModuleCommand('Ticket', '--rls');
		expect((await readdir('src/db/migrations')).sort()).toEqual([
			'29900102030405_existing.ts',
			'29900102030406_create_ticket.ts',
		]);
		expect(await readFile('src/modules/ticket/index.ts', 'utf8')).toContain('TicketPolicy');
		expect(output.logs).toContain('Created RLS module scaffold in: src/modules/ticket/');
	} finally {
		output.restore();
	}
});

test.skipIf(process.platform === 'win32')(
	'cleanup permission failures retain the original collision as cause',
	async () => {
		await setup();
		chmodSync(workspace, 0o777);
		const helper = import.meta.resolve('../../../packages/strata-cli/src/scaffold/scaffoldFile');

		const script = `
import { chmodSync } from 'node:fs';
import { writeScaffoldFiles } from ${JSON.stringify(helper)};
if (process.getuid() === 0) {
  process.setgid(65534);
  process.setuid(65534);
}
try {
  await writeScaffoldFiles([
    { segments: ['locked', 'first.txt'], content: 'Generated', label: 'First' },
    {
      get segments() { chmodSync('locked', 0o500); return ['collision.txt']; },
      content: 'Refused', label: 'Late',
    },
  ]);
  throw new Error('Expected the collision to fail');
} catch (error) {
  if (!(error instanceof AggregateError)) throw error;
  if (!error.cause?.message.includes('Late already exists')) throw error;
  if (!error.errors.some((failure) => failure.code === 'EACCES')) throw error;
} finally {
  chmodSync('locked', 0o700);
}
`;

		const child = Bun.spawnSync([process.execPath, '-e', script], {
			cwd: workspace,
			stdout: 'pipe',
			stderr: 'pipe',
		});

		expect({ status: child.exitCode, errors: child.stderr.toString() }).toEqual({
			status: 0,
			errors: '',
		});
		expect(await readFile('locked/first.txt', 'utf8')).toBe('Generated');
		expect(await readFile('collision.txt', 'utf8')).toBe('Application-owned collision');
	},
);

test('failed first and partial writes clean only acknowledged bytes and preserve concurrent changes', async () => {
	await setup();
	const helper = import.meta.resolve('../../../packages/strata-cli/src/scaffold/scaffoldFile');

	const script = `
import { spyOn } from 'bun:test';
import * as fs from 'node:fs/promises';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
const actualOpen = fs.open;
let scenario;
spyOn(fs, 'open').mockImplementation(async (...args) => {
  const file = await actualOpen(...args);
  const write = file.write.bind(file);
  let calls = 0;
  file.write = async (buffer, offset, length, position) => {
    if (scenario !== 'first' && calls++ === 0) {
      return write(buffer, offset, 3, position);
    }
    if (scenario === 'edited') writeFileSync(args[0], 'App');
    if (scenario === 'replaced') {
      unlinkSync(args[0]);
      writeFileSync(args[0], 'Gen');
    }
    throw Object.assign(new Error('Injected write failure'), { code: 'EIO' });
  };
  return file;
});
const { writeScaffoldFiles } = await import(${JSON.stringify(helper)});
for (scenario of ['first', 'partial', 'edited', 'replaced']) {
  const path = scenario + '.txt';
  try {
    await writeScaffoldFiles([{ segments: [path], content: 'Generated', label: 'Output' }]);
    throw new Error('Expected write failure');
  } catch (error) {
    const changed = scenario === 'edited' || scenario === 'replaced';
    if (changed) {
      if (!(error instanceof AggregateError) || error.cause?.code !== 'EIO') throw error;
      if (readFileSync(path, 'utf8') !== (scenario === 'edited' ? 'App' : 'Gen')) throw error;
    } else {
      if (error.code !== 'EIO' || existsSync(path)) throw error;
    }
  }
}
`;

	const child = Bun.spawnSync([process.execPath, '-e', script], {
		cwd: workspace,
		stdout: 'pipe',
		stderr: 'pipe',
	});

	expect({ status: child.exitCode, errors: child.stderr.toString() }).toEqual({
		status: 0,
		errors: '',
	});
	expect((await readdir(workspace)).sort()).toEqual([
		'collision.txt',
		'edited.txt',
		'replaced.txt',
	]);
});
