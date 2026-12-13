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
		'packages/strata-cli/src/applicationCommands.ts': { funcs: 33.33, lines: 60 },
		'packages/strata-cli/src/bunChildResource.ts': { funcs: 95.83, lines: 97.84 },
		'packages/strata-cli/src/commands/dev.ts': { funcs: 100, lines: 33.33 },
		'packages/strata-cli/src/commands/migrate.ts': { funcs: 100, lines: 73.85 },
		'packages/strata-cli/src/commands/run.ts': { funcs: 0, lines: 25 },
		'packages/strata-cli/src/commands/start.ts': { funcs: 0, lines: 18.75 },
		'packages/strata-cli/src/initialAdmin.ts': { funcs: 100, lines: 98.48 },
		'packages/strata-cli/src/outboxWorker.ts': { funcs: 100, lines: 93.24 },
		'packages/strata-cli/src/queueFailed.ts': { funcs: 100, lines: 94.59 },
		'packages/strata-cli/src/queueWorker.ts': { funcs: 90, lines: 88.57 },
		'packages/strata-cli/src/resolveApp.ts': { funcs: 100, lines: 97.96 },
		'packages/strata-cli/src/runCli.ts': { funcs: 64.29, lines: 70.41 },
		'packages/strata-cli/src/scaffold/makeController.ts': { funcs: 100, lines: 96.3 },
		'packages/strata-cli/src/scaffold/makeFactory.ts': { funcs: 100, lines: 96.3 },
		'packages/strata-cli/src/scaffold/makeJob.ts': { funcs: 100, lines: 89.74 },
		'packages/strata-cli/src/scaffold/makeListener.ts': { funcs: 100, lines: 92.73 },
		'packages/strata-cli/src/scaffold/makeMigration.ts': { funcs: 100, lines: 80 },
		'packages/strata-cli/src/scaffold/makeModel.ts': { funcs: 100, lines: 98.39 },
		'packages/strata-cli/src/scaffold/makeModule.ts': { funcs: 100, lines: 96.12 },
		'packages/strata-cli/src/scaffold/makePolicy.ts': { funcs: 100, lines: 93.1 },
		'packages/strata-cli/src/scaffold/makeRequest.ts': { funcs: 100, lines: 92.86 },
		'packages/strata-cli/src/scaffold/makeView.ts': { funcs: 100, lines: 97.14 },
		'packages/strata-cli/src/scaffold/renderRlsModule.ts': { funcs: 100, lines: 98.67 },
		'packages/strata-cli/src/scaffold/scaffoldFile.ts': { funcs: 100, lines: 83.64 },
		'packages/strata-cli/src/schedule.ts': { funcs: 100, lines: 96.2 },
	},
	starter: {
		'packages/strata-starter/cli.ts': null,
		'packages/strata-starter/src/auth/renderApiRoutes.ts': { funcs: 100, lines: 98.49 },
		'packages/strata-starter/src/auth/renderHttpImports.ts': { funcs: 100, lines: 99.35 },
		'packages/strata-starter/src/controllerActions.ts': { funcs: 100, lines: 95.83 },
		'packages/strata-starter/src/copy.ts': { funcs: 100, lines: 93.62 },
		'packages/strata-starter/src/createEnvironment.ts': { funcs: 100, lines: 97.22 },
		'packages/strata-starter/src/featurePlan.ts': { funcs: 100, lines: 97.93 },
		'packages/strata-starter/src/generate.ts': { funcs: 100, lines: 93.75 },
		'packages/strata-starter/src/parseArgs.ts': { funcs: 100, lines: 96.28 },
		'packages/strata-starter/src/prompt.ts': { funcs: 75, lines: 79.57 },
		'packages/strata-starter/src/renderDocumentation.ts': { funcs: 100, lines: 95.19 },
		'packages/strata-starter/src/renderIntegrations.ts': { funcs: 93.75, lines: 98.68 },
		'packages/strata-starter/src/renderSupportingTools.ts': { funcs: 100, lines: 98.15 },
		'packages/strata-starter/src/selectPrompt.ts': { funcs: 100, lines: 83.77 },
	},
};
