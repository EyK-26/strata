import type { PublishedCoverageBaseline } from './published-coverage.ts';
import type { PublishedSourceId } from './source-gate-scope.ts';

export const COVERAGE_EXEMPT_FILES: readonly string[] = [];

export const COVERAGE_EXEMPT_LIMIT = 0;

export const COVERAGE_EXEMPT_SET: ReadonlySet<string> = new Set(COVERAGE_EXEMPT_FILES);

/** Measured debt by runtime source file. Unlisted files must reach 100%. */
export const PUBLISHED_COVERAGE_BASELINES: Readonly<
	Record<PublishedSourceId, PublishedCoverageBaseline>
> = {
	cli: {
		'packages/strata-framework/cli/cli.ts': null,
		'packages/strata-framework/cli/applicationCommands.ts': { funcs: 70.97, lines: 97.67 },
		'packages/strata-framework/cli/bunChildResource.ts': { funcs: 96.97, lines: 100 },
		'packages/strata-framework/cli/outboxWorker.ts': { funcs: 100, lines: 96.63 },
		'packages/strata-framework/cli/queueWorker.ts': { funcs: 100, lines: 93.15 },
		// Runs only as the server process of `start` and `dev`.
		'packages/strata-framework/cli/serveEntry.ts': null,
		'packages/strata-framework/cli/scaffold/scaffoldFile.ts': { funcs: 100, lines: 89.66 },
		// The entrypoint block runs only in the subprocess that guards the compiler.
		'packages/strata-framework/cli/typecheckGuard.ts': { funcs: 83.33, lines: 94.59 },
		'packages/strata-framework/cli/schedule.ts': { funcs: 100, lines: 97.32 },
	},
	starter: {
		'packages/create-strata/cli.ts': null,
		'packages/create-strata/src/copy.ts': { funcs: 100, lines: 98.21 },
		'packages/create-strata/src/generate.ts': { funcs: 100, lines: 96.86 },
		'packages/create-strata/src/parseArgs.ts': { funcs: 100, lines: 98.76 },
		'packages/create-strata/src/prompt.ts': { funcs: 95.45, lines: 95.47 },
		'packages/create-strata/src/selectPrompt.ts': { funcs: 100, lines: 83.77 },
	},
};
