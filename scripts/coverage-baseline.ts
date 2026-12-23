import type { PublishedCoverageBaseline } from './published-coverage.ts';
import type { PublishedSourceId } from './source-gate-scope.ts';

export const COVERAGE_EXEMPT_FILES = ['src/testing/webViewSmoke.ts'] as const;

export const COVERAGE_EXEMPT_LIMIT = 1;

export const COVERAGE_EXEMPT_SET: ReadonlySet<string> = new Set(COVERAGE_EXEMPT_FILES);

/** Measured debt by runtime source file. Unlisted files must reach 100%. */
export const PUBLISHED_COVERAGE_BASELINES: Readonly<
	Record<PublishedSourceId, PublishedCoverageBaseline>
> = {
	cli: {
		'packages/strata-cli/cli.ts': null,
		'packages/strata-cli/src/applicationCommands.ts': { funcs: 70.97, lines: 97.67 },
		'packages/strata-cli/src/bunChildResource.ts': { funcs: 96.77, lines: 100 },
		'packages/strata-cli/src/outboxWorker.ts': { funcs: 100, lines: 96.7 },
		'packages/strata-cli/src/queueWorker.ts': { funcs: 100, lines: 93.15 },
		'packages/strata-cli/src/runCli.ts': { funcs: 91.67, lines: 94.81 },
		'packages/strata-cli/src/scaffold/makeMigration.ts': { funcs: 100, lines: 95 },
		'packages/strata-cli/src/scaffold/makePolicy.ts': { funcs: 100, lines: 96.97 },
		'packages/strata-cli/src/scaffold/makeView.ts': { funcs: 100, lines: 97.56 },
		'packages/strata-cli/src/scaffold/scaffoldFile.ts': { funcs: 100, lines: 89.45 },
		'packages/strata-cli/src/schedule.ts': { funcs: 100, lines: 97.32 },
	},
	starter: {
		'packages/strata-starter/cli.ts': null,
		'packages/strata-starter/src/controllerActions.ts': { funcs: 100, lines: 95.83 },
		'packages/strata-starter/src/copy.ts': { funcs: 100, lines: 95.89 },
		'packages/strata-starter/src/generate.ts': { funcs: 100, lines: 96.15 },
		'packages/strata-starter/src/parseArgs.ts': { funcs: 100, lines: 98.39 },
		'packages/strata-starter/src/prompt.ts': { funcs: 95.45, lines: 95.47 },
		'packages/strata-starter/src/selectPrompt.ts': { funcs: 100, lines: 83.77 },
	},
};
