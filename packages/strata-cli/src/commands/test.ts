/**
 * `bun strata test`: Bun's test runner with the application's flags, and a record of the last run's
 * results, which --failed reads.
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { spawnBun } from '../spawnBun.ts';
import type { StrataAppConfig } from '../types.ts';

/** The JUnit report of the last recorded run; empty until that run has written one. */
const REPORT = 'node_modules/.cache/strata/test-report.xml';

/** A run narrowed by name leaves tests of a file unrun, so it says nothing about the file. */
const NAME_FILTER = /^(-t|--test-name-pattern(=|$))/;

/** Flags that choose a reporter of the caller's own. */
const REPORTER = /^--reporter(-outfile)?(=|$)/;

const ENTITIES: Readonly<Record<string, string>> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
};

/** The files of a JUnit report that have a failing test, a failing hook or an error. */
function failedFiles(report: string): string[] {
	const files = [...report.matchAll(/<testsuite\s([^>]*)>/g)].flatMap(([, attributes = '']) => {
		const file = /(?:^|\s)file="([^"]*)"/.exec(attributes)?.[1];

		const failures = /(?:^|\s)failures="(\d+)"/.exec(attributes)?.[1];

		return file !== undefined && Number(failures) > 0
			? [file.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ENTITIES[name] ?? '')]
			: [];
	});

	return [...new Set(files)];
}

/** The failed files that still exist; undefined, with the reason printed, when there are none. */
async function filesToRerun(root: string): Promise<string[] | undefined> {
	const report = Bun.file(join(root, REPORT));

	if (!(await report.exists())) {
		throw new Error('No previous test run is recorded. Run bun strata test first.');
	}

	const recorded = await report.text();

	if (!recorded) {
		throw new Error(
			'The previous test run did not finish with a report. Run bun strata test first.',
		);
	}

	const files = failedFiles(recorded).filter((file) => existsSync(join(root, file)));

	if (!files.length) {
		console.log('No test file failed in the previous run.');

		return undefined;
	}

	return files;
}

/** Run Bun tests for the arguments of `bun strata test`, and return the exit code. */
async function runTests(
	app: StrataAppConfig,
	args: readonly string[],
	launch = spawnBun,
): Promise<number> {
	const separator = args.indexOf('--');

	const own = separator < 0 ? args : args.slice(0, separator);

	const forwarded = separator < 0 ? [] : args.slice(separator + 1);

	const passed = own.filter((arg) => arg !== '--database' && arg !== '--failed');

	if (own.includes('--failed')) {
		// A positional would widen the rerun; the value of -t or --timeout is not one.
		const filtered = passed.some(
			(arg, index) =>
				!arg.startsWith('-') &&
				!['-t', '--test-name-pattern', '--timeout'].includes(passed[index - 1] ?? ''),
		);

		if (filtered) {
			throw new Error('--failed chooses the test files itself; leave out the filters.');
		}

		const files = await filesToRerun(app.root);

		if (!files) {
			return 0;
		}

		// ./ makes Bun read the argument as a path instead of a filter.
		passed.push(...files.map((file) => `./${file}`));
	}

	// A watcher never ends a run, and a reporter of the caller's replaces ours.
	const records =
		!own.includes('--watch') &&
		![...passed, ...forwarded].some((arg) => NAME_FILTER.test(arg)) &&
		!forwarded.some((arg) => REPORTER.test(arg));

	const next = join(app.root, `${REPORT}.next`);

	if (records) {
		mkdirSync(join(app.root, 'node_modules/.cache/strata'), { recursive: true });
		rmSync(next, { force: true });
		// Whatever ends this run early must not leave the results of an older one behind.
		writeFileSync(join(app.root, REPORT), '');
	}

	const reporter = records ? ['--reporter=junit', `--reporter-outfile=${next}`] : [];

	const code = await launch(app, ['test', ...reporter, ...passed, ...forwarded]);

	if (records && existsSync(next)) {
		renameSync(next, join(app.root, REPORT));
	}

	return code;
}

export { failedFiles, runTests };
