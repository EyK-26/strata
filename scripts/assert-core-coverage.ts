#!/usr/bin/env bun

import {
	bunTestsFailed,
	collectSpawnOutput,
	digestBunTestOutput,
	reportBunTestFailure,
} from './bun-test-output.ts';
import {
	COVERAGE_EXEMPT_FILES,
	COVERAGE_EXEMPT_LIMIT,
	PUBLISHED_COVERAGE_BASELINES,
} from './coverage-baseline.ts';
import {
	checkRatchet,
	evaluateCoverage,
	isTypeOnlyModule,
	parseCoverageRows,
} from './coverage-scope.ts';
import { evaluatePublishedCoverage, type PublishedCoverageBaseline } from './published-coverage.ts';
import {
	isTypeScriptSource,
	PUBLISHED_SOURCE_SCOPES,
	publishedSourceFiles,
	type PublishedSourceId,
} from './source-gate-scope.ts';
import { testWorkerCount, withTestWorkers } from './test-workers';

const args = process.argv.slice(2);

const report = args.length === 1 && args[0] === '--report-baselines';

if (args.length && !report) {
	throw new Error('Usage: bun scripts/assert-core-coverage.ts [--report-baselines]');
}

const env = { ...process.env };

delete env.API_PREFIX;

const workers = testWorkerCount();

const { output, exitCode } = await withTestWorkers(workers, async (workerEnv) => {
	const proc = Bun.spawn(
		[
			'bun',
			'test',
			'--no-orphans',
			...(workers > 1 ? [`--parallel=${workers}`] : []),
			'--isolate',
			'--coverage',
			'--coverage-reporter=text',
			'--max-concurrency=1',
			'tests/unit',
			'tests/integration',
		],
		{
			cwd: process.cwd(),
			env: {
				...env,
				STRATA_TEST_WORKER_ENV_FILE: workerEnv.STRATA_TEST_WORKER_ENV_FILE,
				SKIP_FIXTURE_TEST_BOOTSTRAP: workerEnv.SKIP_FIXTURE_TEST_BOOTSTRAP,
				CACHE_DRIVER: process.env.CACHE_DRIVER ?? 'array',
				QUEUE_DRIVER: process.env.QUEUE_DRIVER ?? 'sync',
				APP_KEY_PREFIX: 'strata',
				APP_NAME: 'Strata',
			},
			stdout: 'pipe',
			stderr: 'pipe',
		},
	);

	const terminate = () => proc.kill('SIGTERM');

	process.once('SIGINT', terminate);
	process.once('SIGTERM', terminate);
	try {
		const result = await collectSpawnOutput(proc);

		process.stdout.write(digestBunTestOutput(result.output));

		return result;
	} finally {
		process.off('SIGINT', terminate);
		process.off('SIGTERM', terminate);
	}
});

if (bunTestsFailed(output, exitCode)) {
	reportBunTestFailure('Core', output, exitCode);
	process.exit(exitCode === 0 ? 1 : exitCode);
}

const sourceFiles: string[] = [];

const typeOnlyFiles: string[] = [];

const transpiler = new Bun.Transpiler({ loader: 'ts' });

for (const file of new Bun.Glob('src/**/*.ts').scanSync(process.cwd())) {
	const normalized = file.replaceAll('\\', '/');

	if (normalized.endsWith('.d.ts')) {
		continue;
	}

	sourceFiles.push(normalized);

	if (isTypeOnlyModule(transpiler.transformSync(await Bun.file(normalized).text()))) {
		typeOnlyFiles.push(normalized);
	}
}

const rows = parseCoverageRows(output);

const result = evaluateCoverage({
	rows,
	sourceFiles,
	exemptFiles: COVERAGE_EXEMPT_FILES,
	typeOnlyFiles,
});

const failures = [...checkRatchet(result.exemptCount, COVERAGE_EXEMPT_LIMIT)];

if (result.enforcedCount === 0) {
	failures.push('Core coverage gate found no enforced src/ files.');
}

if (result.staleExemptions.length > 0) {
	failures.push(
		`Coverage exemptions point at files that no longer exist; delete them from coverage-baseline.ts:\n${result.staleExemptions
			.map((file) => `  ${file}`)
			.join('\n')}`,
	);
}

if (result.neverLoaded.length > 0) {
	failures.push(
		`Enforced files were never loaded by any test, so their coverage is unknown:\n${result.neverLoaded
			.map((file) => `  ${file}`)
			.join('\n')}`,
	);
}

if (result.uncovered.length > 0) {
	failures.push(
		`Core coverage is below 100%:\n${result.uncovered
			.map((row) => `  ${row.file} funcs=${row.funcs} lines=${row.lines}`)
			.join('\n')}`,
	);
}

const transpilers = {
	ts: transpiler,
	tsx: new Bun.Transpiler({ loader: 'tsx' }),
	js: new Bun.Transpiler({ loader: 'js' }),
	jsx: new Bun.Transpiler({ loader: 'jsx' }),
};

const candidates: Partial<Record<PublishedSourceId, PublishedCoverageBaseline>> = {};

for (const scope of PUBLISHED_SOURCE_SCOPES) {
	const runtime: string[] = [];

	for (const file of publishedSourceFiles(scope, process.cwd())) {
		const loader = file.endsWith('.jsx')
			? 'jsx'
			: file.endsWith('.tsx')
				? 'tsx'
				: isTypeScriptSource(file)
					? 'ts'
					: 'js';

		const js = transpilers[loader].transformSync(await Bun.file(file).text());

		if (!isTypeOnlyModule(js)) {
			runtime.push(file);
		}
	}

	const coverage = evaluatePublishedCoverage(runtime, rows, PUBLISHED_COVERAGE_BASELINES[scope.id]);

	candidates[scope.id] = coverage.candidate;

	const missing = coverage.total - coverage.loaded;

	const debt = Object.keys(coverage.candidate).length;

	console.log(
		`${scope.label} coverage: ${coverage.full}/${coverage.total} runtime sources at 100%, ` +
			`${missing} without coverage rows, ${debt} with coverage debt.`,
	);

	if (!coverage.loaded) {
		failures.push(`${scope.label} coverage gate found no published runtime source coverage rows.`);
	}

	if (report) {
		continue;
	}

	if (coverage.stale.length) {
		failures.push(
			`${scope.label} coverage baseline contains missing or type-only sources:\n` +
				`  ${coverage.stale.join('\n  ')}`,
		);
	}

	if (coverage.belowFloor.length) {
		const details = coverage.belowFloor.map(({ file, actual, floor }) => {
			const measured = actual ? `funcs=${actual.funcs} lines=${actual.lines}` : 'no coverage row';

			return `  ${file}: ${measured}; floor funcs=${floor.funcs} lines=${floor.lines}`;
		});

		failures.push(`${scope.label} coverage is below its file baselines:\n${details.join('\n')}`);
	}

	if (coverage.improved.length) {
		console.log(
			`${scope.label} coverage improved for ${coverage.improved.length} file(s). ` +
				`Measure the new floors with --report-baselines.\n  ${coverage.improved.join('\n  ')}`,
		);
	}
}

if (report) {
	console.log(`PUBLISHED_COVERAGE_BASELINES = ${JSON.stringify(candidates, null, '\t')}`);
}

if (failures.length > 0) {
	console.error(failures.join('\n\n'));
	process.exit(1);
}

if (result.redeemable.length > 0) {
	console.log(
		`${result.redeemable.length} exempt file(s) now reach 100%. Remove them from coverage-baseline.ts and lower COVERAGE_EXEMPT_LIMIT:\n${result.redeemable
			.map((file) => `  ${file}`)
			.join('\n')}`,
	);
}

console.log(
	`Core coverage gate passed (${result.enforcedCount} enforced, ${result.exemptCount} exempt).`,
);
