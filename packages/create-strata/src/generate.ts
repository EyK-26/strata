import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { SUPPORTED_BUN_VERSION } from './bunRuntime.ts';
import { applyGeneratedModes, copyTree, formatGeneratedTree, writeText } from './copy.ts';
import { createProjectEnvironment } from './createEnvironment.ts';
import { authLabel, decide, type Decisions } from './decisions.ts';
import { type Flags, parseFlags, usage } from './flags.ts';
import { askQuestions } from './questions.ts';
import { renderAgentInstructions } from './renderAgentInstructions.ts';
import { renderAuthConfig } from './renderAuth.ts';
import { renderReactPages, renderSiteCss } from './renderAuthViews.ts';
import { renderApplicationTs } from './renderBootstrap.ts';
import { CI_WORKFLOW, renderCiWorkflow } from './renderCi.ts';
import {
	COMPOSE_UP,
	renderDockerCompose,
	renderDockerfile,
	renderDockerignore,
} from './renderDocker.ts';
import { renderReadme } from './renderDocumentation.ts';
import { renderEnvExample } from './renderEnvironment.ts';
import { renderHttpFiles } from './renderHttp.ts';
import { renderIntegrationMigrations } from './renderIntegrationMigrations.ts';
import {
	renderAccountSchemaMigration,
	renderFrameworkSchemaMigration,
	renderSeedTs,
} from './renderMigrations.ts';
import { renderUserModel } from './renderModels.ts';
import {
	renderGitignore,
	renderPackageJson,
	renderPrettierIgnore,
} from './renderProjectMetadata.ts';
import { renderRuntimeGrantsTs } from './renderRuntimeGrants.ts';
import { renderBunfig, renderHttpTest, renderTestSetup } from './renderTesting.ts';
import { STARTER_VERSION } from './version.ts';

interface GenerateOptions {
	projectName: string;
	targetDir: string;
	flags: Flags;
	templateRoot: string;
}

const PROJECT_NAME_PATTERN = /^[a-z0-9][a-z0-9-_]*$/i;

function starterPackageRoot(): string {
	return join(import.meta.dir, '..');
}

function resolveTemplateRoot(root = starterPackageRoot()): string {
	const fromDist = join(root, 'templates');

	if (existsSync(join(fromDist, 'tsconfig.json'))) {
		return fromDist;
	}

	const nested = join(root, 'dist/templates');

	if (existsSync(join(nested, 'tsconfig.json'))) {
		return nested;
	}

	return fromDist;
}

function assertProjectName(projectName: string): void {
	if (!PROJECT_NAME_PATTERN.test(projectName)) {
		throw new Error('Project name must contain only letters, numbers, hyphens, and underscores.');
	}
}

/**
 * `my-app`, `./my-app`, and `/tmp/my-app` are all accepted. The last path
 * segment becomes the project name; the rest selects where to write.
 */
function resolveProjectTarget(
	rawTarget: string,
	cwd: string,
): { projectName: string; targetDir: string } {
	const targetDir = resolve(cwd, rawTarget.trim());

	const projectName = basename(targetDir);

	assertProjectName(projectName);

	return { projectName, targetDir };
}

function writeGeneratedFiles(options: GenerateOptions, decisions: Decisions): void {
	const { targetDir, projectName } = options;

	const src = join(targetDir, 'src');

	writeText(join(targetDir, '.bun-version'), `${SUPPORTED_BUN_VERSION}\n`);
	writeText(join(targetDir, 'AGENTS.md'), renderAgentInstructions(projectName, decisions));
	writeText(join(targetDir, '.env.example'), renderEnvExample(projectName, decisions));
	writeText(join(targetDir, '.gitignore'), renderGitignore());
	writeText(join(targetDir, '.prettierignore'), renderPrettierIgnore());
	writeText(join(targetDir, 'package.json'), renderPackageJson(projectName, decisions));
	writeText(join(targetDir, 'README.md'), renderReadme(projectName, decisions));
	writeText(join(targetDir, 'tests/http.test.ts'), renderHttpTest(decisions));
	writeText(join(targetDir, 'tests/setup.ts'), renderTestSetup());
	writeText(join(targetDir, 'bunfig.toml'), renderBunfig());

	if (decisions.ci) {
		writeText(join(targetDir, CI_WORKFLOW), renderCiWorkflow(projectName, decisions));
	}

	writeText(join(targetDir, 'Dockerfile'), renderDockerfile(decisions.react));
	writeText(join(targetDir, '.dockerignore'), renderDockerignore());
	writeText(join(targetDir, 'docker-compose.yml'), renderDockerCompose(projectName, decisions));

	writeText(join(src, 'config/auth.ts'), renderAuthConfig(decisions));
	writeText(join(src, 'app.ts'), renderApplicationTs(projectName, decisions));

	writeText(join(src, 'models/User.ts'), renderUserModel(decisions));

	if (decisions.workspaces) {
		writeText(join(src, 'db/runtimeGrants.ts'), renderRuntimeGrantsTs());
	}

	writeText(
		join(src, 'db/migrations/0001_framework.ts'),
		renderFrameworkSchemaMigration(decisions),
	);
	writeText(
		join(src, 'db/migrations/0002_account_schema.ts'),
		renderAccountSchemaMigration(decisions),
	);

	for (const [path, source] of Object.entries(renderIntegrationMigrations(decisions))) {
		writeText(join(src, path), source);
	}

	writeText(join(src, 'db/seed.ts'), renderSeedTs());
	for (const [path, source] of Object.entries(renderHttpFiles(decisions))) {
		writeText(join(src, path), source);
	}

	if (decisions.react) {
		writeText(join(targetDir, 'public/assets/site.css'), renderSiteCss());

		for (const [path, source] of Object.entries(renderReactPages(decisions, projectName))) {
			writeText(join(targetDir, path), source);
		}
	}

	mkdirSync(join(targetDir, 'storage'), { recursive: true });
	writeText(join(targetDir, 'storage/.gitkeep'), '');
}

function printNextSteps(projectName: string, decisions: Decisions, cdTarget = projectName): void {
	console.log(`\nCreated Strata app in ${projectName}/\n`);
	console.log(
		`frontend=${decisions.react ? 'react' : 'api'}  db=postgres  auth=${authLabel(decisions)}  services=${decisions.services.join('+')}`,
	);
	console.log('\nNext steps:');

	if (cdTarget !== '.') {
		console.log(`  cd ${cdTarget}`);
	}

	console.log(
		'  Review .env for local services and provider credentials (private keys are ready).',
	);
	console.log(`  ${COMPOSE_UP}`);
	console.log('  bun install');

	console.log(
		decisions.workspaces
			? '  bun run db:migrate # Initializes workspace 1 on an empty local database'
			: '  bun run db:migrate',
	);

	console.log('  bun run dev\n');
	console.log('The strata binary is local to the app, so use the bun run scripts above.');
	console.log('Run it directly with bun strata <command> from inside the app directory.\n');
}

/** What an empty target may already hold: a fresh `git clone` of an empty repository. */
const ADOPTABLE_ENTRIES = new Set(['.git']);

/**
 * Create the target directory, or adopt an existing empty one (including `.`). mkdir is the
 * ownership boundary: it refuses files and dangling symlinks, and a directory with content is
 * refused, so existing application data is never overwritten. Returns the entries an adopted
 * directory already held, or undefined when generation created the directory.
 */
function claimTarget(targetDir: string): ReadonlySet<string> | undefined {
	try {
		mkdirSync(targetDir);

		return undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
			throw error;
		}
	}

	const entries = lstatSync(targetDir).isDirectory() ? readdirSync(targetDir) : undefined;

	if (entries?.every((entry) => ADOPTABLE_ENTRIES.has(entry))) {
		return new Set(entries);
	}

	throw new Error(
		`Output path already exists: ${targetDir}. Choose a new path or an empty directory; existing projects are never overwritten.`,
	);
}

function generateProject(options: GenerateOptions, formatter?: 'bun'): Decisions {
	assertProjectName(options.projectName);
	const decisions = decide(options.flags);

	mkdirSync(dirname(options.targetDir), { recursive: true });
	const adopted = claimTarget(options.targetDir);

	const owned = lstatSync(options.targetDir);

	try {
		copyTree(
			options.templateRoot,
			options.targetDir,
			options.projectName,
			new Set(['overlays', 'public', 'views']),
		);
		writeGeneratedFiles(options, decisions);

		if (formatter) {
			formatGeneratedTree(options.targetDir);
		}

		// An adopted directory keeps its owner's mode; everything generated gets explicit modes.
		applyGeneratedModes(options.targetDir, adopted === undefined);
	} catch (error) {
		// Never remove a path replaced by another owner while rendering, nor anything that was
		// in an adopted directory before generation started.
		try {
			const current = lstatSync(options.targetDir);

			if (current.dev === owned.dev && current.ino === owned.ino) {
				if (adopted === undefined) {
					rmSync(options.targetDir, { recursive: true, force: true });
				} else {
					for (const entry of readdirSync(options.targetDir)) {
						if (!adopted.has(entry)) {
							rmSync(join(options.targetDir, entry), { recursive: true, force: true });
						}
					}
				}
			}
		} catch (cleanupError) {
			if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
				throw new AggregateError(
					[error, cleanupError],
					'Starter generation and owned-output cleanup failed.',
				);
			}
		}
		throw error;
	}

	return decisions;
}

/** The streams the questions are asked on. */
type Terminal = {
	stdin: NodeJS.ReadableStream & { isTTY?: boolean };
	stdout: NodeJS.WritableStream & { isTTY?: boolean };
};

async function runCreateStrata(
	argv: string[],
	cwd = process.cwd(),
	{ stdin, stdout }: Terminal = process,
): Promise<number> {
	let flags: Flags;

	try {
		flags = parseFlags(argv);
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);

		return 1;
	}

	if (flags.version) {
		console.log(`create-strata ${STARTER_VERSION}`);

		return 0;
	}

	if (flags.help) {
		console.log(usage());

		return 0;
	}

	try {
		const target = flags.directory;

		const explicitPath =
			target && (target.startsWith('./') || target.startsWith('../') || isAbsolute(target));

		if (!explicitPath && existsSync(join(cwd, 'src/app.ts'))) {
			throw new Error(
				'This directory is already a Strata project. Add capabilities with bun strata install, or give an explicit path for a new app.',
			);
		}

		if (!flags.yes) {
			if (!(stdin.isTTY && stdout.isTTY)) {
				throw new Error(
					'The questions need a terminal. Pass --yes to generate an app with the flags given and the defaults.',
				);
			}

			// What the command line already gets wrong is refused before the first question.
			decide(flags);

			if (target) {
				resolveProjectTarget(target, cwd);
			}

			const answered = await askQuestions(flags, stdin, stdout, (directory) =>
				resolveProjectTarget(directory, cwd),
			);

			if (!answered) {
				console.error('\nCancelled; nothing was written.');

				return 130;
			}

			flags = answered;
		}

		const directory = flags.directory ?? 'strata-app';

		const { projectName, targetDir } = resolveProjectTarget(directory, cwd);

		const decisions = generateProject(
			{ projectName, targetDir, flags, templateRoot: resolveTemplateRoot() },
			'bun',
		);

		createProjectEnvironment(targetDir, projectName, decisions);

		printNextSteps(projectName, decisions, directory);

		return 0;
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);

		return 1;
	}
}

export type { GenerateOptions };
export {
	generateProject,
	printNextSteps,
	resolveProjectTarget,
	resolveTemplateRoot,
	runCreateStrata,
};
