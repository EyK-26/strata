#!/usr/bin/env bun

/**
 * CI change scope: decide whether a change only touches documentation.
 *
 * A documentation-only pull request runs the build, the static checks, the unit suite and the
 * compilation of the guides' samples, which read the repository docs. The service-backed suites run
 * for every other change. Anything this script cannot classify runs the full suite.
 */

import { gitEnvironment } from './git-environment';

type ChangeScope = 'docs' | 'full';

/** Docs that a service-backed or packed-package check reads. Changing one runs everything. */
const FULL_SCOPE_DOCS: ReadonlySet<string> = new Set([
	'docs/getting-started.md',
	'docs/single-sign-on.md',
]);

/** Root Markdown files and Markdown under docs/; package, template and test Markdown is code. */
function isRepositoryDoc(path: string): boolean {
	if (!path.endsWith('.md') || FULL_SCOPE_DOCS.has(path)) {
		return false;
	}

	return !path.includes('/') || path.startsWith('docs/');
}

function classifyChangedFiles(files: readonly string[]): ChangeScope {
	return files.length > 0 && files.every(isRepositoryDoc) ? 'docs' : 'full';
}

const MISSING_COMMIT = /^0+$/;

/** The commits to compare, or undefined when the event gives none to compare against. */
function diffRange(
	env: Readonly<Record<string, string | undefined>>,
): [string, string] | undefined {
	const base = env.CHANGE_BASE?.trim();

	const head = env.CHANGE_HEAD?.trim();

	if (!base || !head || MISSING_COMMIT.test(base) || MISSING_COMMIT.test(head)) {
		return undefined;
	}

	return [base, head];
}

function changedFiles(base: string, head: string, cwd?: string): string[] {
	// Three dots compare against the merge base; --no-renames lists both sides of a rename.
	const result = Bun.spawnSync(
		['git', 'diff', '--name-only', '-z', '--no-renames', `${base}...${head}`, '--'],
		{
			cwd,
			env: gitEnvironment(process.env),
		},
	);

	if (result.exitCode !== 0) {
		throw new Error(`git diff failed: ${result.stderr.toString().trim()}`);
	}

	return result.stdout.toString().split('\0').filter(Boolean);
}

function resolveScope(
	env: Readonly<Record<string, string | undefined>>,
	listFiles: (base: string, head: string) => string[] = changedFiles,
): ChangeScope {
	// Release admission accepts a successful push on main. Only PRs can run fewer checks.
	if (env.GITHUB_EVENT_NAME !== 'pull_request') {
		return 'full';
	}

	const range = diffRange(env);

	if (!range) {
		return 'full';
	}

	try {
		return classifyChangedFiles(listFiles(...range));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));

		return 'full';
	}
}

if (import.meta.main) {
	const scope = resolveScope(process.env);

	console.error(`CI change scope: ${scope}`);
	console.log(`scope=${scope}`);
}

export {
	changedFiles,
	classifyChangedFiles,
	type ChangeScope,
	diffRange,
	FULL_SCOPE_DOCS,
	resolveScope,
};
