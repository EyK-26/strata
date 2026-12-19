import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

const prePush = readFileSync('scripts/pre-push.sh', 'utf8');

const rootScripts = (
	JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> }
).scripts;

/** The package.json files whose built dist/ the export check reads. */
const checkedPackages = [
	...readFileSync('scripts/verify-export-types.ts', 'utf8').matchAll(
		/'(packages\/[^']+\/package\.json)'/g,
	),
].map((match) => match[1] ?? '');

test('the export check reads at least the core, bootstrap and CLI packages', () => {
	expect(checkedPackages).toEqual([
		'packages/strata-core/package.json',
		'packages/strata-bootstrap/package.json',
		'packages/strata-cli/package.json',
	]);
});

test('the hook builds every package whose dist/ the export check reads', () => {
	expect(prePush).toContain('bun run build:packages');

	for (const path of checkedPackages) {
		const { name } = JSON.parse(readFileSync(path, 'utf8')) as { name: string };

		const script = Object.keys(rootScripts).find(
			(key) => rootScripts[key] === `bun run --filter ${name} build`,
		);

		expect({
			name,
			inBuildPackages: rootScripts['build:packages']?.includes(`bun run ${script}`),
		}).toEqual({
			name,
			inBuildPackages: true,
		});
	}
});

test('the hook builds before it checks the built exports', () => {
	const build = prePush.indexOf('bun run build:packages');

	expect(build).toBeGreaterThan(-1);
	expect(prePush.indexOf('bun run verify:exports:built')).toBeGreaterThan(build);
});

test('the hook runs only checks that need no services', () => {
	const commands = [...prePush.matchAll(/^bun run ([a-z:-]+)/gm)].map((match) => match[1]);

	expect(commands).toEqual(['validate:static', 'test:tooling', 'verify:exports:built', 'unit']);
	expect(prePush).not.toContain('docker');
});

test('the hook lets nested Git operations discover their own repository', () => {
	const git = Bun.which('git');

	if (!git) {
		throw new Error('Git is required for the pre-push hook test.');
	}

	const hook = resolve('scripts/pre-push.sh');

	const root = mkdtempSync(join(tmpdir(), 'strata-pre-push-'));

	try {
		const home = join(root, 'home');

		const bin = join(root, 'bin');

		const primary = join(root, 'primary');

		const linked = join(root, 'linked');

		const nested = join(root, 'nested');

		for (const directory of [home, bin, primary, nested]) {
			mkdirSync(directory);
		}

		const env = {
			PATH: [bin, dirname(git), '/usr/bin', '/bin'].join(delimiter),
			HOME: home,
			XDG_CONFIG_HOME: join(home, '.config'),
			TMPDIR: root,
			GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
			GIT_CONFIG_NOSYSTEM: '1',
			GIT_AUTHOR_NAME: 'Hook fixture',
			GIT_AUTHOR_EMAIL: 'hook@example.test',
			GIT_COMMITTER_NAME: 'Hook fixture',
			GIT_COMMITTER_EMAIL: 'hook@example.test',
		};

		const gitIn = (cwd: string, ...args: string[]) => {
			const result = Bun.spawnSync([git, ...args], { cwd, env, stdout: 'pipe', stderr: 'pipe' });

			expect(result.exitCode, `git ${args.join(' ')}: ${result.stderr.toString()}`).toBe(0);

			return result.stdout.toString().trim();
		};

		for (const directory of [primary, nested]) {
			gitIn(directory, 'init', '--initial-branch=main', '--template=');
			writeFileSync(join(directory, 'tracked.txt'), 'Initial fixture\n');
			gitIn(directory, 'add', 'tracked.txt');
			gitIn(directory, 'commit', '-m', 'Initial fixture');
		}

		gitIn(primary, 'worktree', 'add', '-b', 'linked', linked);
		writeFileSync(join(linked, '.bun-version'), '1.5.0\n');
		writeFileSync(join(linked, 'probe.txt'), 'linked worktree\n');
		writeFileSync(join(nested, 'probe.txt'), 'nested repository\n');

		const shim = join(bin, 'bun');

		writeFileSync(
			shim,
			`#!/bin/sh
set -eu
case "$*" in
  --version) printf '1.5.0\\n' ;;
  'run test:tooling')
    git -C "$STRATA_HOOK_TEST_NESTED" switch -c nested-check
    git -C "$STRATA_HOOK_TEST_NESTED" config --local strata-hook.result nested
    git -C "$STRATA_HOOK_TEST_NESTED" add probe.txt
    ;;
esac
`,
		);
		chmodSync(shim, 0o700);

		const indexPath = (directory: string) =>
			gitIn(directory, 'rev-parse', '--path-format=absolute', '--git-path', 'index');

		const snapshot = () => ({
			refs: gitIn(primary, 'show-ref', '--heads'),
			config: gitIn(primary, 'config', '--local', '--list'),
			worktrees: [primary, linked].map((directory) => ({
				head: gitIn(directory, 'symbolic-ref', 'HEAD'),
				commit: gitIn(directory, 'rev-parse', 'HEAD'),
				index: readFileSync(indexPath(directory)),
			})),
		});

		const before = snapshot();

		const result = Bun.spawnSync(['sh', hook], {
			cwd: linked,
			env: {
				...env,
				GIT_DIR: gitIn(linked, 'rev-parse', '--absolute-git-dir'),
				GIT_WORK_TREE: linked,
				GIT_INDEX_FILE: indexPath(linked),
				STRATA_HOOK_TEST_NESTED: nested,
			},
			stdout: 'pipe',
			stderr: 'pipe',
		});

		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(snapshot()).toEqual(before);
		expect(gitIn(nested, 'symbolic-ref', 'HEAD')).toBe('refs/heads/nested-check');
		expect(gitIn(nested, 'config', '--local', '--get', 'strata-hook.result')).toBe('nested');
		expect(gitIn(nested, 'ls-files')).toBe('probe.txt\ntracked.txt');
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
});
