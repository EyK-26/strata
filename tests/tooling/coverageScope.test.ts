import { describe, expect, test } from 'bun:test';

import {
	type CoverageRow,
	evaluateCoverage,
	isTypeOnlyModule,
	parseCoverageRows,
} from '../../scripts/coverage-scope.ts';
import { evaluatePublishedCoverage } from '../../scripts/published-coverage.ts';
import {
	isPublishedSource,
	PUBLISHED_SOURCE_SCOPES,
	publishedSourceFiles,
} from '../../scripts/source-gate-scope.ts';

const REPORT = `
-------------------------------|---------|---------|-------------------
File                           | % Funcs | % Lines | Uncovered Line #s
-------------------------------|---------|---------|-------------------
All files                      |   91.20 |   88.40 |
 src/core/auth/policy.ts       |  100.00 |  100.00 |
 src/core/auth/jwt.ts          |   90.00 |   72.50 | 41-48,80
 src/core/http/response.ts     |   50.00 |   33.00 | 12-90
-------------------------------|---------|---------|-------------------
`;

describe('parseCoverageRows', () => {
	test('reads funcs and lines for each src file and ignores summary rows', () => {
		expect(parseCoverageRows(REPORT)).toEqual([
			{ file: 'src/core/auth/policy.ts', funcs: 100, lines: 100 },
			{ file: 'src/core/auth/jwt.ts', funcs: 90, lines: 72.5 },
			{ file: 'src/core/http/response.ts', funcs: 50, lines: 33 },
		]);
	});

	test('keeps the first row when bun repeats a file across suites', () => {
		const rows = parseCoverageRows(
			' src/a.ts | 100.00 | 100.00 |\n src/a.ts | 10.00 | 10.00 |\n'.replace(/src/g, 'src/core'),
		);

		expect(rows).toHaveLength(1);
		expect(rows[0]?.lines).toBe(100);
	});

	test('keeps canonical package paths and excludes bundle output', () => {
		const rows = parseCoverageRows(
			[
				' /checkout/packages/strata-framework/cli/cli.ts | 20.00 | 43.00 |',
				' ./packages/create-strata/src/generate.ts | 100.00 | 76.50 |',
				' packages\\strata-framework\\cli\\openapi.ts | 22.00 | 32.00 |',
				' packages/create-strata/dist/cli.js | 100.00 | 100.00 |',
				' packages/other/src/private.ts | 25.00 | 25.00 |',
			].join('\n'),
			'/checkout',
		);

		expect(rows).toEqual([
			{ file: 'packages/strata-framework/cli/cli.ts', funcs: 20, lines: 43 },
			{ file: 'packages/create-strata/src/generate.ts', funcs: 100, lines: 76.5 },
			{ file: 'packages/strata-framework/cli/openapi.ts', funcs: 22, lines: 32 },
		]);
	});

	test('returns nothing for output without a coverage table', () => {
		expect(parseCoverageRows('12 pass\n0 fail\n')).toEqual([]);
	});
});

describe('isTypeOnlyModule', () => {
	test('treats erased output as type-only, including comment-only leftovers', () => {
		expect(isTypeOnlyModule('')).toBe(true);
		expect(isTypeOnlyModule('   \n\t ')).toBe(true);
		expect(isTypeOnlyModule('// interface erased\n')).toBe(true);
		expect(isTypeOnlyModule('/* block */\n\n')).toBe(true);
	});

	test('treats any emitted statement as runtime code', () => {
		expect(isTypeOnlyModule('export * from "./a.js";')).toBe(false);
		expect(isTypeOnlyModule('// note\nconst a = 1;')).toBe(false);
	});
});

describe('evaluateCoverage', () => {
	const rows: CoverageRow[] = [
		{ file: 'src/core/a.ts', funcs: 100, lines: 100 },
		{ file: 'src/core/b.ts', funcs: 80, lines: 60 },
	];

	test('fails every file under 100%', () => {
		const result = evaluateCoverage({ rows, sourceFiles: ['src/core/a.ts', 'src/core/b.ts'] });

		expect(result.uncovered.map((row) => row.file)).toEqual(['src/core/b.ts']);
		expect(result.enforcedCount).toBe(2);
	});

	test('fails a file whose lines all ran but one of its functions never did', () => {
		const result = evaluateCoverage({
			rows: [...rows, { file: 'src/core/uncalled.ts', funcs: 75, lines: 100 }],
			sourceFiles: ['src/core/a.ts', 'src/core/uncalled.ts'],
		});

		expect(result.uncovered).toEqual([{ file: 'src/core/uncalled.ts', funcs: 75, lines: 100 }]);
	});

	test('reports a file that no test ever loaded', () => {
		const result = evaluateCoverage({
			rows,
			sourceFiles: ['src/core/a.ts', 'src/core/never-imported.ts'],
		});

		expect(result.neverLoaded).toEqual(['src/core/never-imported.ts']);
	});

	test('does not report type-only modules as unloaded', () => {
		const result = evaluateCoverage({
			rows,
			sourceFiles: ['src/core/a.ts', 'src/core/types.ts'],
			typeOnlyFiles: ['src/core/types.ts'],
		});

		expect(result.neverLoaded).toEqual([]);
	});
});

describe('published coverage scope', () => {
	test('starts at the CLI entry and includes typed runtime source without built or declaration files', () => {
		const [cli, starter] = PUBLISHED_SOURCE_SCOPES;

		expect(publishedSourceFiles(cli, process.cwd())).toContain(
			'packages/strata-framework/cli/cli.ts',
		);
		expect(publishedSourceFiles(starter, process.cwd())).toContain(
			'packages/create-strata/src/renderAuth.ts',
		);
		expect(isPublishedSource('packages/strata-framework/cli/example.tsx', cli)).toBe(true);
		expect(isPublishedSource('packages/strata-framework/cli/example.d.ts', cli)).toBe(false);
		expect(isPublishedSource('packages/create-strata/dist/cli.js', starter)).toBe(false);
	});

	test('keeps measured floors per file and reports an unloaded new source', () => {
		const entry = 'packages/strata-framework/cli/cli.ts';

		const cli = 'packages/strata-framework/cli/runCli.ts';

		const newFile = 'packages/strata-framework/cli/new.ts';

		const starter = 'packages/create-strata/src/generate.ts';

		const report = evaluatePublishedCoverage(
			[entry, cli, newFile],
			[
				{ file: starter, funcs: 100, lines: 100 },
				{ file: cli, funcs: 48, lines: 100 },
			],
			{ [entry]: null, [cli]: { funcs: 50, lines: 90 } },
		);

		expect(report.loaded).toBe(1);
		expect(report.total).toBe(3);
		expect(report.belowFloor).toEqual([
			{ file: newFile, floor: { funcs: 100, lines: 100 }, actual: null },
			{ file: cli, floor: { funcs: 50, lines: 90 }, actual: { funcs: 48, lines: 100 } },
		]);
		expect(report.candidate).toEqual({
			[entry]: null,
			[cli]: { funcs: 48, lines: 100 },
			[newFile]: null,
		});
	});

	test('flags lost measurement, stale paths and opportunities to raise the baseline', () => {
		const improved = 'packages/create-strata/src/improved.ts';

		const absent = 'packages/create-strata/src/absent.ts';

		const deleted = 'packages/create-strata/src/deleted.ts';

		const newlyLoaded = 'packages/create-strata/cli.ts';

		const report = evaluatePublishedCoverage(
			[improved, absent, newlyLoaded],
			[
				{ file: improved, funcs: 71, lines: 60 },
				{ file: newlyLoaded, funcs: 0, lines: 20 },
			],
			{
				[improved]: { funcs: 70, lines: 60 },
				[absent]: { funcs: 0, lines: 0 },
				[deleted]: null,
				[newlyLoaded]: null,
			},
		);

		expect(report.improved).toEqual([newlyLoaded, improved]);
		expect(report.stale).toEqual([deleted]);
		expect(report.belowFloor).toEqual([
			{ file: absent, floor: { funcs: 0, lines: 0 }, actual: null },
		]);
	});
});
