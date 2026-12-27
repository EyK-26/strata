import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { changedFiles } from '../../scripts/ci-change-scope.ts';
import { GIT_LOCATION_VARIABLES, gitEnvironment } from '../../scripts/git-environment.ts';
import { git } from '../helpers/git.ts';
import { restoreEnvVar } from '../helpers/restoreEnv.ts';

const HOOK_VARIABLES = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'] as const;

const saved = HOOK_VARIABLES.map((name) => [name, process.env[name]] as const);

const roots: string[] = [];

afterEach(async () => {
	for (const [name, previous] of saved) {
		restoreEnvVar(name, previous);
	}

	for (const root of roots.splice(0)) {
		await rm(root, { recursive: true, force: true });
	}
});

async function repository(prefix: string): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), prefix));

	roots.push(root);
	git(root, 'init', '-q', '-b', 'main');
	git(root, 'config', 'user.email', 'ci@example.test');
	git(root, 'config', 'user.name', 'CI');
	await writeFile(join(root, 'checkout.ts'), 'export {};\n');
	git(root, 'add', '.');
	git(root, 'commit', '-q', '-m', 'checkout');

	return root;
}

/** Every ref of `root` with the commit it names, read with Git's own discovery. */
function refs(root: string): string {
	return git(root, 'for-each-ref', '--format=%(refname) %(objectname)');
}

test('the list covers every repository-local variable the installed Git reports', () => {
	const result = Bun.spawnSync(['git', 'rev-parse', '--local-env-vars'], { stdout: 'pipe' });

	expect(result.exitCode).toBe(0);
	const reported = result.stdout.toString().split('\n').filter(Boolean);

	expect(reported.length).toBeGreaterThan(0);
	expect(reported.filter((name) => !GIT_LOCATION_VARIABLES.includes(name))).toEqual([]);
});

test('the environment drops repository-local variables and keeps everything else', () => {
	const environment = gitEnvironment({
		GIT_DIR: '/checkout/.git',
		GIT_WORK_TREE: '/checkout',
		GIT_INDEX_FILE: '/checkout/.git/index',
		GIT_COMMON_DIR: '/checkout/.git',
		GIT_AUTHOR_NAME: 'CI',
		PATH: '/usr/bin',
	});

	expect(environment).toEqual({ GIT_AUTHOR_NAME: 'CI', PATH: '/usr/bin' });
});

test('Git variables inherited from a hook leave the checkout that ran it untouched', async () => {
	const checkout = await repository('strata-hook-checkout-');

	const before = refs(checkout);

	const index = await Bun.file(join(checkout, '.git/index')).bytes();

	// What Git exports to a hook in a linked worktree: absolute paths to the running checkout.
	process.env.GIT_DIR = join(checkout, '.git');
	process.env.GIT_WORK_TREE = checkout;
	process.env.GIT_INDEX_FILE = join(checkout, '.git/index');

	const scratch = await mkdtemp(join(tmpdir(), 'strata-hook-scratch-'));

	roots.push(scratch);
	git(scratch, 'init', '-q', '-b', 'main');
	git(scratch, 'config', 'user.email', 'ci@example.test');
	git(scratch, 'config', 'user.name', 'CI');
	await writeFile(join(scratch, 'code.ts'), 'export {};\n');
	git(scratch, 'add', '.');
	git(scratch, 'commit', '-q', '-m', 'base');
	const base = git(scratch, 'rev-parse', 'HEAD');

	git(scratch, 'checkout', '-q', '-b', 'change');
	git(scratch, 'mv', 'code.ts', 'notes.md');
	git(scratch, 'commit', '-q', '-m', 'rename');
	const head = git(scratch, 'rev-parse', 'HEAD');

	git(scratch, 'checkout', '-q', 'main');

	// Scripts that take a working directory read the repository found there, too.
	expect(changedFiles(base, head, scratch).sort()).toEqual(['code.ts', 'notes.md']);
	expect(git(scratch, 'branch', '--format=%(refname:short)').split('\n')).toEqual([
		'change',
		'main',
	]);
	expect(git(scratch, 'log', '--format=%s', 'change')).toBe('rename\nbase');

	expect(refs(checkout)).toBe(before);
	expect(await Bun.file(join(checkout, '.git/index')).bytes()).toEqual(index);
	expect(git(checkout, 'status', '--porcelain')).toBe('');
});
