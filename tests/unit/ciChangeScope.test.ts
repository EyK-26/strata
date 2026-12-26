import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	changedFiles,
	classifyChangedFiles,
	diffRange,
	FULL_SCOPE_DOCS,
	resolveScope,
} from '../../scripts/ci-change-scope.ts';
import { git as runGit } from '../helpers/git.ts';

const root = join(import.meta.dir, '../..');

describe('CI change scope', () => {
	test('root and docs/ Markdown alone is a documentation change', () => {
		expect(classifyChangedFiles(['README.md'])).toBe('docs');
		expect(classifyChangedFiles(['CLAUDE.md', 'docs/QUEUES.md', 'docs/guides/deep/Page.md'])).toBe(
			'docs',
		);
	});

	test('any code, config or package file runs the full suite', () => {
		for (const file of [
			'src/core/index.ts',
			'package.json',
			'bun.lock',
			'.github/workflows/ci.yml',
			'docs/openapi.json',
			'scripts/ci-change-scope.ts',
		]) {
			expect(classifyChangedFiles(['README.md', file])).toBe('full');
		}
	});

	test('Markdown that ships in packages, templates or fixtures runs the full suite', () => {
		for (const file of [
			'packages/strata-framework/CHANGELOG.md',
			'packages/create-strata/README.md',
			'packages/create-strata/templates/README.md',
			'tests/fixtures/commercial/README.md',
			'.github/pull_request_template.md',
		]) {
			expect(classifyChangedFiles([file])).toBe('full');
		}
	});

	test('docs that service-backed checks read run the full suite, and they exist', () => {
		for (const file of FULL_SCOPE_DOCS) {
			expect(existsSync(join(root, file))).toBe(true);
			expect(classifyChangedFiles([file])).toBe('full');
			expect(classifyChangedFiles(['README.md', file])).toBe('full');
		}
	});

	test('an empty change list runs the full suite', () => {
		expect(classifyChangedFiles([])).toBe('full');
	});

	test('a missing or zero commit runs the full suite without reading git', () => {
		const unused = () => {
			throw new Error('git must not be read');
		};

		for (const env of [
			{},
			{ CHANGE_BASE: 'abc' },
			{ CHANGE_HEAD: 'def' },
			{ CHANGE_BASE: ' ', CHANGE_HEAD: 'def' },
			{ CHANGE_BASE: '0000000000000000000000000000000000000000', CHANGE_HEAD: 'def' },
			{ CHANGE_BASE: 'abc', CHANGE_HEAD: '0000000' },
		]) {
			expect(diffRange(env)).toBeUndefined();
			expect(resolveScope({ ...env, GITHUB_EVENT_NAME: 'pull_request' }, unused)).toBe('full');
		}
	});

	test('the changed files decide the scope, and a git failure runs the full suite', () => {
		const env = { CHANGE_BASE: ' abc ', CHANGE_HEAD: 'def', GITHUB_EVENT_NAME: 'pull_request' };

		expect(diffRange(env)).toEqual(['abc', 'def']);
		expect(
			resolveScope(env, (base, head) => {
				expect([base, head]).toEqual(['abc', 'def']);

				return ['docs/GUIDE.md'];
			}),
		).toBe('docs');
		expect(resolveScope(env, () => ['src/core/index.ts'])).toBe('full');
		expect(
			resolveScope(env, () => {
				throw new Error('unknown revision');
			}),
		).toBe('full');
	});

	test('the git diff compares against the merge base and lists both sides of a rename', async () => {
		const repo = await mkdtemp(join(tmpdir(), 'strata-change-scope-'));

		const git = (...args: string[]) => runGit(repo, ...args);

		try {
			git('init', '-q', '-b', 'main');
			git('config', 'user.email', 'ci@example.test');
			git('config', 'user.name', 'CI');
			await writeFile(join(repo, 'code.ts'), 'export {};\n');
			git('add', '.');
			git('commit', '-q', '-m', 'base');
			const base = git('rev-parse', 'HEAD');

			git('checkout', '-q', '-b', 'change');
			git('mv', 'code.ts', 'notes.md');
			git('commit', '-q', '-m', 'rename');
			const head = git('rev-parse', 'HEAD');

			// A later commit on main is not part of the change.
			git('checkout', '-q', 'main');
			await writeFile(join(repo, 'later.ts'), 'export {};\n');
			git('add', '.');
			git('commit', '-q', '-m', 'later');
			const tip = git('rev-parse', 'HEAD');

			expect(changedFiles(base, head, repo).sort()).toEqual(['code.ts', 'notes.md']);
			expect(changedFiles(tip, head, repo).sort()).toEqual(['code.ts', 'notes.md']);
			expect(classifyChangedFiles(changedFiles(tip, head, repo))).toBe('full');
			expect(() => changedFiles('missing', head, repo)).toThrow('git diff failed');

			await mkdir(join(repo, ' docs'));
			await writeFile(join(repo, ' docs', 'guide.md'), '# Outside docs\n');
			git('add', '.');
			git('commit', '-q', '-m', 'Markdown outside docs');
			const misplaced = changedFiles(tip, git('rev-parse', 'HEAD'), repo);

			expect(misplaced).toEqual([' docs/guide.md']);
			expect(classifyChangedFiles(misplaced)).toBe('full');
		} finally {
			await rm(repo, { recursive: true, force: true });
		}
	});
});

test('only pull requests can use documentation-only scope', () => {
	const env = { CHANGE_BASE: 'a', CHANGE_HEAD: 'b' };

	let diffs = 0;

	const docs = () => {
		diffs++;

		return ['README.md'];
	};

	expect(resolveScope({ ...env, GITHUB_EVENT_NAME: 'push' }, docs)).toBe('full');
	expect(resolveScope({ ...env, GITHUB_EVENT_NAME: 'workflow_dispatch' }, docs)).toBe('full');
	expect(resolveScope(env, docs)).toBe('full');
	expect(diffs).toBe(0);
	expect(resolveScope({ ...env, GITHUB_EVENT_NAME: 'pull_request' }, docs)).toBe('docs');
	expect(diffs).toBe(1);
});
