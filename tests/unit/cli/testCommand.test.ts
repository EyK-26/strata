import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { failedFiles, run } from '#cli/commands/test';
import { runCli } from '#cli/runCli';
import type { StrataAppConfig } from '#cli/types';

import { commandInput } from '../../helpers/commandLine';
import { writeFakeApplication } from '../../helpers/fakeApplication';

import { captureConsole, replaceHandlers, repoRoot } from './helpers';

const RECORD = 'node_modules/.cache/strata/test-report.xml';

const suite = (file: string, failures: number) =>
	`<testsuite name="${file}" file="${file}" tests="2" failures="${failures}" time="0">`;

async function withRoot(check: (app: StrataAppConfig) => Promise<void>) {
	const root = await mkdtemp(join(tmpdir(), 'strata-test-command-'));

	try {
		await check({ root });
	} finally {
		await rm(root, { force: true, recursive: true });
	}
}

/** A launcher that writes `report` where the reporter flag points, as Bun does. */
function launcher(calls: string[][], report?: string, code = 0) {
	return async (_app: StrataAppConfig, argv: string[]) => {
		calls.push(argv);
		const outfile = argv.find((arg) => arg.startsWith('--reporter-outfile='));

		if (outfile && report !== undefined) {
			await writeFile(outfile.slice('--reporter-outfile='.length), report);
		}

		return code;
	};
}

/** `bun strata test` with `argv`, returning the exit status it leaves. */
async function runTests(
	app: StrataAppConfig,
	argv: readonly string[],
	launch: Parameters<typeof run>[2],
): Promise<number> {
	const before = process.exitCode;

	process.exitCode = 0;
	try {
		await run(app, commandInput('test', argv), launch);

		return Number(process.exitCode);
	} finally {
		process.exitCode = before ?? 0;
	}
}

/** What `strata test` puts before the caller's arguments. */
const TIMEOUT = '--timeout=30000';

const reporterFlags = (root: string) => [
	'--reporter=junit',
	`--reporter-outfile=${join(root, RECORD)}.next`,
];

describe('strata test', () => {
	test.each([
		[['Product', 'Order']],
		[['--watch']],
		[['--bail']],
		[['--bail=3', 'Product']],
		[['-t', 'creates a product']],
		[['--test-name-pattern', 'adds']],
		[['--test-name-pattern=adds']],
		[['--timeout', '100']],
		[['--timeout=100']],
		[['-u']],
		[['--update-snapshots']],
		[['--coverage']],
	])('passes %p to bun test unchanged', (args) =>
		withRoot(async (app) => {
			const calls: string[][] = [];

			expect(await runTests(app, args, launcher(calls, '', 3))).toBe(3);
			const unrecorded = args.some((arg) => /^(--watch|-t|--test-name-pattern)/.test(arg));

			expect(calls).toEqual([
				['test', TIMEOUT, ...(unrecorded ? [] : reporterFlags(app.root)), ...args],
			]);
		}),
	);

	test('everything after -- reaches bun untouched, and a reporter of its own is not replaced', () =>
		withRoot(async (app) => {
			const calls: string[][] = [];

			await runTests(app, ['a', '--', '--rerun-each=2', '--database'], launcher(calls));
			await runTests(app, ['--', '--reporter=dots'], launcher(calls));
			await runTests(app, ['--', '--reporter-outfile', 'x.xml'], launcher(calls));

			expect(calls).toEqual([
				['test', TIMEOUT, ...reporterFlags(app.root), 'a', '--rerun-each=2', '--database'],
				['test', TIMEOUT, '--reporter=dots'],
				['test', TIMEOUT, '--reporter-outfile', 'x.xml'],
			]);
		}));

	test('--failed reruns the failed files of the previous run by path', () =>
		withRoot(async (app) => {
			const output = captureConsole();

			try {
				await expect(runTests(app, ['--failed'], launcher([]))).rejects.toThrow(
					'No previous test run is recorded. Run bun strata test first.',
				);

				await mkdir(join(app.root, 'tests'));
				await writeFile(join(app.root, 'tests/a & b.test.ts'), '');
				await writeFile(join(app.root, 'tests/ok.test.ts'), '');
				const report = [
					suite('tests/a &amp; b.test.ts', 1),
					suite('tests/a &amp; b.test.ts', 1),
					suite('tests/ok.test.ts', 0),
					suite('tests/deleted.test.ts', 1),
				].join('\n');

				await runTests(app, [], launcher([], report, 1));
				const calls: string[][] = [];

				// A passing run of some of the tests of a file does not clear it.
				await runTests(app, ['--failed', '-t', 'adds', '--bail'], launcher(calls, ''));
				await runTests(app, ['-t=adds'], launcher(calls, suite('tests/ok.test.ts', 0)));
				await runTests(app, ['--', '-t', 'adds'], launcher(calls));
				await runTests(app, ['--failed'], launcher(calls, report));

				expect(calls).toEqual([
					['test', TIMEOUT, '-t', 'adds', '--bail', './tests/a & b.test.ts'],
					['test', TIMEOUT, '-t=adds'],
					['test', TIMEOUT, '-t', 'adds'],
					['test', TIMEOUT, ...reporterFlags(app.root), './tests/a & b.test.ts'],
				]);

				await runTests(app, [], launcher([], suite('tests/ok.test.ts', 0)));
				const none: string[][] = [];

				expect(await runTests(app, ['--failed'], launcher(none))).toBe(0);
				expect(none).toEqual([]);
				expect(output.logs.at(-1)).toBe('No test file failed in the previous run.');

				await expect(runTests(app, ['--failed', 'Product'], launcher([]))).rejects.toThrow(
					'--failed chooses the test files itself; leave out the filters.',
				);
			} finally {
				output.restore();
			}
		}));

	test.each([
		[
			['--', '--preload', './setup.ts'],
			['--preload', './setup.ts'],
		],
		[
			['--preload', './setup.ts'],
			['--preload', './setup.ts'],
		],
		[
			['--rerun-each', '2'],
			['--rerun-each', '2'],
		],
	])('--failed passes on a bun flag with its value: %p', (argv, passed) =>
		withRoot(async (app) => {
			await mkdir(join(app.root, 'tests'));
			await writeFile(join(app.root, 'tests/bad.test.ts'), '');
			await runTests(app, [], launcher([], suite('tests/bad.test.ts', 1), 1));
			const calls: string[][] = [];

			await runTests(app, ['--failed', ...argv], launcher(calls));

			expect(calls).toEqual([
				['test', TIMEOUT, ...reporterFlags(app.root), ...passed, './tests/bad.test.ts'],
			]);
		}),
	);

	test('--failed refuses to answer from before a run that wrote no report', () =>
		withRoot(async (app) => {
			await runTests(app, [], launcher([], suite('tests/ok.test.ts', 0)));
			// A preload that throws, or a crash: bun exits without a report.
			await runTests(app, [], launcher([], undefined, 1));
			const calls: string[][] = [];

			await expect(runTests(app, ['--failed'], launcher(calls))).rejects.toThrow(
				'The previous test run did not finish with a report. Run bun strata test first.',
			);
			const crash = async () => {
				throw new Error('spawn failed');
			};

			await runTests(app, [], launcher([], suite('tests/ok.test.ts', 0)));
			await expect(runTests(app, [], crash)).rejects.toThrow('spawn failed');
			await expect(runTests(app, ['--failed'], launcher(calls))).rejects.toThrow('did not finish');
			expect(calls).toEqual([]);
		}));

	test('reads failures, hook failures and load errors from the report of a real run', () =>
		withRoot(async (app) => {
			await mkdir(join(app.root, 'tests'));
			const files = {
				'ok.test.ts': "import { test } from 'bun:test'; test('ok', () => {});",
				'assert.test.ts':
					"import { describe, test } from 'bun:test'; describe('g', () => test('bad', () => { throw new Error('x'); }));",
				'hook.test.ts':
					"import { beforeAll, test } from 'bun:test'; beforeAll(() => { throw new Error('x'); }); test('a', () => {});",
				'load.test.ts': "import './missing'; import { test } from 'bun:test'; test('a', () => {});",
				'top.test.ts':
					"import { test } from 'bun:test'; test('a', () => {}); throw new Error('x');",
			};

			for (const [name, source] of Object.entries(files)) {
				await writeFile(join(app.root, 'tests', name), source);
			}

			const child = Bun.spawn(
				[process.execPath, 'test', '--reporter=junit', '--reporter-outfile=report.xml'],
				{ cwd: app.root, stdout: 'ignore', stderr: 'ignore' },
			);

			await child.exited;

			expect(failedFiles(await Bun.file(join(app.root, 'report.xml')).text()).sort()).toEqual([
				'tests/assert.test.ts',
				'tests/hook.test.ts',
				'tests/load.test.ts',
				'tests/top.test.ts',
			]);
		}));

	test('the command line keeps -- and option values together', () =>
		withRoot(async (app) => {
			await writeFakeApplication(app.root);
			const calls: string[][] = [];

			const output = captureConsole();

			const replaced = replaceHandlers({
				test: (_app, { rest }) => {
					calls.push([...rest]);
				},
			});

			try {
				const run = (...argv: string[]) => runCli(argv, { cwd: app.root });

				expect(await run('test', 'a', 'b', '-t', '-x', '--', '--help', '--verbose')).toBe(0);
				expect(await run('test', '--timeout=1', '--bail=2', '-u')).toBe(0);
				expect(await run('test', '--rerun-each=2', '--only')).toBe(0);
			} finally {
				replaced.mockRestore();
				output.restore();
			}

			expect(calls).toEqual([
				['a', 'b', '-t', '-x', '--help', '--verbose'],
				['--timeout=1', '--bail=2', '-u'],
				['--rerun-each=2', '--only'],
			]);
		}));

	test('a real run records failures that --failed then reruns alone', () =>
		withRoot(async (app) => {
			await mkdir(join(app.root, 'tests'));
			await writeFile(
				join(app.root, 'tests/bad.test.ts'),
				"import { test } from 'bun:test'; test('bad', () => { throw new Error('x'); });",
			);
			await writeFile(
				join(app.root, 'tests/bad.test.tsx'),
				"import { test } from 'bun:test'; test('other', () => {});",
			);
			const cli = join(repoRoot, 'packages/strata-framework/cli/commands/test.ts');

			await writeFile(
				join(app.root, 'run.ts'),
				`import { run } from ${JSON.stringify(cli)};
import { commandInput } from ${JSON.stringify(join(repoRoot, 'tests/helpers/commandLine.ts'))};
const input = commandInput('test', process.argv.slice(2));
await run({ root: process.cwd() }, input, async (app, argv) => {
	const child = Bun.spawn([process.execPath, ...argv], { cwd: app.root, stdout: 'inherit', stderr: 'inherit' });
	return await child.exited;
});`,
			);
			const run = async (...args: string[]) => {
				const child = Bun.spawn([process.execPath, 'run.ts', ...args], {
					cwd: app.root,
					stdout: 'pipe',
					stderr: 'pipe',
				});

				const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);

				return { stderr, code };
			};

			expect((await run()).stderr).toContain('Ran 2 tests across 2 files');
			const again = await run('--failed');

			expect(again.code).toBe(1);
			expect(again.stderr).toContain('Ran 1 test across 1 file');
		}));
});
