import {
	isPublishedSource,
	normalizeSourcePath,
	PUBLISHED_SOURCE_SCOPES,
} from './source-gate-scope.ts';

interface CoverageRow {
	file: string;
	funcs: number;
	lines: number;
}

interface CoverageEvaluation {
	uncovered: CoverageRow[];
	neverLoaded: string[];
	staleExemptions: string[];
	redeemable: string[];
	enforcedCount: number;
	exemptCount: number;
}

const COVERAGE_ROW_PATTERN = /^\s*([^|]+?)\s*\|\s*(\d+(?:\.\d+)?)\s*\|\s*(\d+(?:\.\d+)?)\s*\|/;

const COMMENT_PATTERN = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;

function parseCoverageRows(output: string, cwd = process.cwd()): CoverageRow[] {
	const rows: CoverageRow[] = [];

	const seen = new Set<string>();

	for (const line of output.split(/\r?\n/)) {
		const match = line.match(COVERAGE_ROW_PATTERN);

		if (!match) {
			continue;
		}

		const file = normalizeSourcePath(match[1]?.trim() ?? '', cwd);

		const funcs = Number(match[2]);

		const lines = Number(match[3]);

		const eligible =
			file.startsWith('src/') ||
			PUBLISHED_SOURCE_SCOPES.some((scope) => isPublishedSource(file, scope));

		if (!eligible || seen.has(file) || funcs > 100 || lines > 100) {
			continue;
		}

		seen.add(file);
		rows.push({ file, funcs, lines });
	}

	return rows;
}

/** Every function ran and every line ran. Bun reports no branch coverage. */
function fullyCovered(row: CoverageRow): boolean {
	return row.funcs >= 100 && row.lines >= 100;
}

function isTypeOnlyModule(transpiledJs: string): boolean {
	return transpiledJs.replace(COMMENT_PATTERN, '').trim().length === 0;
}

function evaluateCoverage(input: {
	rows: readonly CoverageRow[];
	sourceFiles: readonly string[];
	exemptFiles: readonly string[];
	typeOnlyFiles?: readonly string[];
}): CoverageEvaluation {
	const exempt = new Set(input.exemptFiles);

	const onDisk = new Set(input.sourceFiles);

	const typeOnly = new Set(input.typeOnlyFiles ?? []);

	const reported = new Map(input.rows.map((row) => [row.file, row]));

	const uncovered: CoverageRow[] = [];

	const neverLoaded: string[] = [];

	let enforcedCount = 0;

	for (const file of [...onDisk].sort()) {
		if (exempt.has(file)) {
			continue;
		}

		enforcedCount += 1;
		const row = reported.get(file);

		if (!row) {
			if (!typeOnly.has(file)) {
				neverLoaded.push(file);
			}

			continue;
		}

		if (!fullyCovered(row)) {
			uncovered.push(row);
		}
	}

	const staleExemptions = input.exemptFiles.filter((file) => !onDisk.has(file)).sort();

	const redeemable = input.exemptFiles
		.filter((file) => {
			const row = reported.get(file);

			return onDisk.has(file) && row !== undefined && fullyCovered(row);
		})
		.sort();

	return {
		uncovered,
		neverLoaded,
		staleExemptions,
		redeemable,
		enforcedCount,
		exemptCount: input.exemptFiles.length,
	};
}

function checkRatchet(exemptCount: number, limit: number): string[] {
	const errors: string[] = [];

	if (exemptCount > limit) {
		errors.push(
			`Coverage exemptions grew from ${limit} to ${exemptCount}. New files must be tested, not exempted.`,
		);
	}

	if (exemptCount < limit) {
		errors.push(
			`Coverage exemptions dropped to ${exemptCount}; lower COVERAGE_EXEMPT_LIMIT to ${exemptCount} to lock the win in.`,
		);
	}

	return errors;
}

export type { CoverageEvaluation, CoverageRow };
export { checkRatchet, evaluateCoverage, isTypeOnlyModule, parseCoverageRows };
