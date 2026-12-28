import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { writeScaffoldFiles } from '#cli/scaffold/scaffoldFile';
import { tableCreationGuard } from '#cli/scaffold/utils';

import { makeModelCommand } from '../../helpers/scaffoldCommands';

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

test.each([
	['a parent that is a file', ['new', 'first.txt'], ['collision.txt', 'x.txt'], 'not a directory'],
	['a path outside the application', ['new', 'first.txt'], ['..', 'x.txt'], 'must stay inside'],
	['a directory name too long', ['new', 'first.txt'], ['n'.repeat(300), 'x.txt'], 'ENAMETOOLONG'],
	['a file name too long', ['new', 'first.txt'], ['new', `${'n'.repeat(300)}.txt`], 'ENAMETOOLONG'],
])('%s is refused and nothing stays', async (_, first, refused, message) => {
	await setup();
	await expect(
		writeScaffoldFiles([
			{ segments: first, content: 'Generated', label: 'First' },
			{ segments: refused, content: 'Refused', label: 'Late' },
		]),
	).rejects.toThrow(message);
	expect(await readdir(workspace)).toEqual(['collision.txt']);
});

test('a cleanup that fails reports its error beside the failure that caused it', async () => {
	await setup();
	// A directory where the written file was cannot be removed as a file.
	const failure = await collideAfter(() => {
		unlinkSync('new/first.txt');
		mkdirSync('new/first.txt');
	}).catch((error: unknown) => error);

	if (!(failure instanceof AggregateError)) {
		throw failure;
	}

	expect(String(failure.cause)).toContain('Late already exists');
	expect(failure.errors).toHaveLength(2);
	expect(await readdir('new')).toEqual(['first.txt']);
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
	await writeFile('src/app.ts', 'export default { auth: {}, workspaces: true };\n');
	await mkdir('src/db', { recursive: true });
	await writeFile('src/db/migrations', 'Application-owned file');
	const output = captureConsole();

	try {
		await expect(makeModelCommand('Ticket', '-mfs')).rejects.toThrow('not a directory');
		expect(output.logs).toEqual([]);
		expect((await readdir('src')).sort()).toEqual(['app.ts', 'config', 'db']);
		expect(await readFile('src/db/migrations', 'utf8')).toBe('Application-owned file');
		await rm('src/db/migrations');
		await mkdir('src/db/migrations');
		await writeFile('src/db/migrations/29900102030405_existing.ts', '// Existing migration\n');
		await makeModelCommand('Ticket', '-mfs');
		expect((await readdir('src/db/migrations')).sort()).toEqual([
			'29900102030405_existing.ts',
			'29900102030406_create_tickets.ts',
		]);
		expect(await readFile('src/db/migrations/29900102030406_create_tickets.ts', 'utf8')).toContain(
			'schema.createWorkspaceTable("tickets"',
		);
	} finally {
		output.restore();
	}
});

test.skipIf(process.platform === 'win32')(
	'cleanup permission failures retain the original collision as cause',
	async () => {
		await setup();
		chmodSync(workspace, 0o777);
		const helper = import.meta.resolve('#cli/scaffold/scaffoldFile');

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

test('a write that fails leaves no file behind', async () => {
	await setup();
	const helper = import.meta.resolve('#cli/scaffold/scaffoldFile');

	const script = `
import { spyOn } from 'bun:test';
import * as fs from 'node:fs/promises';
const actualOpen = fs.open;
spyOn(fs, 'open').mockImplementation(async (...args) => {
  const file = await actualOpen(...args);
  const write = file.write.bind(file);
  file.writeFile = async () => {
    await write('Gen');
    throw Object.assign(new Error('Injected write failure'), { code: 'EIO' });
  };
  return file;
});
const { writeScaffoldFiles } = await import(${JSON.stringify(helper)});
try {
  await writeScaffoldFiles([{ segments: ['new', 'partial.txt'], content: 'Generated', label: 'Output' }]);
  throw new Error('Expected write failure');
} catch (error) {
  if (error.code !== 'EIO') throw error;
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
	expect(await readdir(workspace)).toEqual(['collision.txt']);
});
