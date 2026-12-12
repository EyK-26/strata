import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runNewCommand } from '../../../src/cli/commands/new';

import { captureConsole, mockProcessExit, repoRoot } from './helpers';

const tempDirectories: string[] = [];

afterEach(async () => {
	process.chdir(repoRoot);

	while (tempDirectories.length > 0) {
		const directory = tempDirectories.pop();

		if (directory) {
			await rm(directory, { recursive: true, force: true });
		}
	}
});

async function withTempProject(run: (workspace: string) => Promise<void>): Promise<void> {
	const created = await mkdtemp(join(tmpdir(), 'strata-cli-new-'));

	tempDirectories.push(created);
	const workspace = await realpath(created);

	process.chdir(workspace);

	await run(workspace);
}

const shippedPaths = {
	templateRoot: join(repoRoot, 'templates/scaffold'),
	starterGenerate: join(repoRoot, 'packages/strata-starter/src/generate.ts'),
};

describe('runNewCommand', () => {
	test('keeps files that already exist in the project instead of overwriting them', async () => {
		await withTempProject(async (workspace) => {
			await mkdir(join(workspace, 'docs'), { recursive: true });
			await writeFile(join(workspace, 'docs/API.md'), 'project-owned notes\n');

			const output = captureConsole();

			try {
				await runNewCommand(shippedPaths, ['--template=api', '--env=.env.test']);
			} finally {
				output.restore();
			}

			expect(await readFile(join(workspace, 'docs/API.md'), 'utf8')).toBe('project-owned notes\n');
			expect(await readFile(join(workspace, '.env.test'), 'utf8')).toBe('FRONTEND_MODE=api\n');
		});
	});

	test('skips a scaffold tree that is not installed and still records the mode', async () => {
		await withTempProject(async (workspace) => {
			const emptyTemplates = join(workspace, 'no-templates');

			await mkdir(emptyTemplates);

			const output = captureConsole();

			try {
				await runNewCommand({ ...shippedPaths, templateRoot: emptyTemplates }, [
					'--frontend=api',
					'--env=.env.test',
				]);
			} finally {
				output.restore();
			}

			expect(existsSync(join(workspace, 'resources'))).toBe(false);
			expect(await readFile(join(workspace, '.env.test'), 'utf8')).toBe('FRONTEND_MODE=api\n');
			expect(output.logs.some((line) => line.includes('API-only mode enabled.'))).toBe(true);
		});
	});

	test('in-place React requires an existing renderer and leaves app files unchanged', async () => {
		await withTempProject(async (workspace) => {
			await expect(
				runNewCommand(shippedPaths, ['--frontend=react', '--env=.env.test']),
			).rejects.toThrow('bunx create-strata');
			expect(existsSync(join(workspace, '.env.test'))).toBe(false);
			expect(existsSync(join(workspace, 'docs'))).toBe(false);

			await mkdir(join(workspace, 'resources/js'), { recursive: true });
			const renderer = join(workspace, 'resources/js/render.tsx');

			await writeFile(renderer, '// Existing application renderer\n');
			const output = captureConsole();

			try {
				await runNewCommand(shippedPaths, ['--frontend', 'react', '--env=.env.test']);
			} finally {
				output.restore();
			}

			expect(await readFile(renderer, 'utf8')).toBe('// Existing application renderer\n');
			expect(await readFile(join(workspace, '.env.test'), 'utf8')).toBe('FRONTEND_MODE=react\n');
			expect(existsSync(join(workspace, 'frontend'))).toBe(false);
			expect(existsSync(join(workspace, 'views'))).toBe(false);
			expect(existsSync(join(workspace, 'docs'))).toBe(false);
		});
	});

	test('ignores empty arguments and value-flag operands when finding the project name', async () => {
		await withTempProject(async (workspace) => {
			const output = captureConsole();

			try {
				await runNewCommand(shippedPaths, ['', '--env', 'not-a-project', '--env=.env.test']);
			} finally {
				output.restore();
			}

			expect(existsSync(join(workspace, 'not-a-project'))).toBe(false);
			expect(await readFile(join(workspace, '.env.test'), 'utf8')).toBe('FRONTEND_MODE=api\n');
		});
	});

	test('points at create-strata when the starter generator is not installed', async () => {
		await withTempProject(async (workspace) => {
			const output = captureConsole();

			const exit = mockProcessExit();

			try {
				await expect(
					runNewCommand(
						{ ...shippedPaths, starterGenerate: join(workspace, 'missing/generate.ts') },
						['kit-app'],
					),
				).rejects.toThrow('process.exit');
			} finally {
				exit.restore();
				output.restore();
			}

			expect(exit.getCode()).toBe(1);
			expect(output.errors).toContain(
				'Creating a new directory uses create-strata. Run: bunx create-strata kit-app',
			);
			expect(existsSync(join(workspace, 'kit-app'))).toBe(false);
		});
	});

	test('exits with the create-strata status when project generation fails', async () => {
		await withTempProject(async (workspace) => {
			const output = captureConsole();

			const exit = mockProcessExit();

			try {
				await expect(
					runNewCommand(shippedPaths, ['kit-bad', '--database=not-a-database', '--yes']),
				).rejects.toThrow('process.exit');
			} finally {
				exit.restore();
				output.restore();
			}

			expect(exit.getCode()).toBe(1);
			expect(output.errors.length).toBeGreaterThan(0);
			expect(existsSync(join(workspace, 'kit-bad'))).toBe(false);
		});
	});
});
