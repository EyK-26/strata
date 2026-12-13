import type { CoverageRow } from './coverage-scope.ts';

type CoverageFloor = Readonly<Pick<CoverageRow, 'funcs' | 'lines'>>;

/** A null floor records a runtime source for which Bun supplied no row. */
type PublishedCoverageBaseline = Readonly<Record<string, CoverageFloor | null>>;

const FULL_COVERAGE = { funcs: 100, lines: 100 };

function evaluatePublishedCoverage(
	runtimeFiles: readonly string[],
	rows: readonly CoverageRow[],
	baseline: PublishedCoverageBaseline,
) {
	const runtime = new Set(runtimeFiles);

	const reported = new Map(rows.map((row) => [row.file, row]));

	const candidate: Record<string, CoverageFloor | null> = {};

	const belowFloor: Array<{
		file: string;
		floor: CoverageFloor;
		actual: CoverageFloor | null;
	}> = [];

	const improved: string[] = [];

	let loaded = 0;

	let full = 0;

	for (const file of [...runtime].sort()) {
		const row = reported.get(file);

		const actual = row ? { funcs: row.funcs, lines: row.lines } : null;

		const recorded = Object.hasOwn(baseline, file) ? baseline[file] : undefined;

		const floor = recorded === undefined ? FULL_COVERAGE : recorded;

		if (actual) {
			loaded += 1;
		}

		if (actual?.funcs === 100 && actual.lines === 100) {
			full += 1;
		} else {
			candidate[file] = actual;
		}

		if (floor && (!actual || actual.funcs < floor.funcs || actual.lines < floor.lines)) {
			belowFloor.push({ file, floor, actual });
		} else if (actual && (!floor || actual.funcs > floor.funcs || actual.lines > floor.lines)) {
			improved.push(file);
		}
	}

	const stale = Object.keys(baseline)
		.filter((file) => !runtime.has(file))
		.sort();

	return { belowFloor, candidate, full, improved, loaded, stale, total: runtime.size };
}

export type { PublishedCoverageBaseline };
export { evaluatePublishedCoverage };
