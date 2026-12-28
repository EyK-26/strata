import type { PublishedCoverageBaseline } from './published-coverage.ts';
import type { PublishedSourceId } from './source-gate-scope.ts';

/**
 * Measured floors of command line and create-strata files. A file that is not listed, and every
 * file under `src`, must reach 100%.
 */
export const PUBLISHED_COVERAGE_BASELINES: Readonly<
	Record<PublishedSourceId, PublishedCoverageBaseline>
> = {
	cli: {
		'packages/strata-framework/cli/cli.ts': null,
		'packages/strata-framework/cli/applicationCommands.ts': { funcs: 81.25, lines: 100 },
		// Runs only as the server process of `start` and `dev`.
		'packages/strata-framework/cli/serveEntry.ts': null,
		// The entrypoint block runs only in the subprocess that guards the compiler.
		'packages/strata-framework/cli/typecheckGuard.ts': { funcs: 83.33, lines: 94.59 },
	},
	starter: {
		'packages/create-strata/cli.ts': null,
	},
};
