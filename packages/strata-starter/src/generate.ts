import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { SUPPORTED_BUN_VERSION } from './bunRuntime.ts';
import {
	applyGeneratedModes,
	copyTree,
	formatGeneratedTree,
	removeIfExists,
	writeText,
} from './copy.ts';
import { createProjectEnvironment } from './createEnvironment.ts';
import { compileStarterFeatures, type StarterFeaturePlan } from './featurePlan.ts';
import { adoptStarter, installCapability } from './installCapability.ts';
import type { ParsedFlags } from './parseArgs.ts';
import { parseCreateStrataArgs, usage } from './parseArgs.ts';
import { resolveStarterPlan } from './prompt.ts';
import { renderAgentInstructions } from './renderAgentInstructions.ts';
import { renderAuthConfig, renderAuthDirectory, renderAuthProvider } from './renderAuth.ts';
import { renderReactPages, renderSiteCss } from './renderAuthViews.ts';
import {
	renderConfigTs,
	renderCreateAppTs,
	renderOutboxRegistryTs,
	renderPoliciesRegisterTs,
	renderScheduleTs,
	renderServerTs,
	renderStrataConfigTs,
} from './renderBootstrap.ts';
import { CI_WORKFLOW, renderCiWorkflow } from './renderCi.ts';
import { renderCliRegisterTs } from './renderCli.ts';
import { renderDatabaseTs, renderEnsureDatabaseTs } from './renderDatabase.ts';
import {
	POSTGRES_ROLE_SCRIPT,
	renderDockerCompose,
	renderDockerfile,
	renderDockerignore,
} from './renderDocker.ts';
import {
	encryptionRotationMigrationName,
	renderEncryptionRotationMigration,
} from './renderEncryptionRotation.ts';
import {
	renderApiDocs,
	renderEnvExample,
	renderGitignore,
	renderLayersManifest,
	renderPackageJson,
	renderPostgresAppRoleInitSql,
	renderReadme,
} from './renderEnv.ts';
import { renderHttpFiles } from './renderHttp.ts';
import { renderInitialAdminMigration } from './renderInitialAdmin.ts';
import {
	billingMigrationName,
	renderApplyStripeWebhook,
	renderBillingMigration,
} from './renderIntegrations.ts';
import {
	renderAccountStateMigration,
	renderAuthCredentialIndexesMigration,
	renderOutboxMigration,
	renderSeedTs,
	renderStarterSchemaMigration,
} from './renderMigrations.ts';
import {
	renderApiTokenModel,
	renderAuthOneTimeTokenModel,
	renderModelsRegister,
	renderUserFactory,
	renderUserModel,
} from './renderModels.ts';
import { renderPasskeyBrowser } from './renderPasskeys.ts';
import { renderRuntimeGrantsTs } from './renderRuntimeGrants.ts';
import { renderHttpTest } from './renderTesting.ts';
import {
	renderDispatchOutboundWebhookJob,
	renderDispatchWebhook,
	renderWebhooksMigration,
	webhookMigrationName,
} from './renderWebhooks.ts';
import type { GenerateOptions } from './types.ts';
import { compareStarter, readUpgradePlan } from './upgradePlan.ts';
import { STARTER_VERSION } from './version.ts';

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

function writeGeneratedFiles(options: GenerateOptions, plan: StarterFeaturePlan): void {
	const { decisions } = plan;

	const { targetDir, projectName } = options;

	const { layers } = plan;

	const src = join(targetDir, 'src');

	writeText(join(targetDir, '.bun-version'), `${SUPPORTED_BUN_VERSION}\n`);
	writeText(join(targetDir, 'AGENTS.md'), renderAgentInstructions(projectName, plan));
	writeText(join(targetDir, '.env.example'), renderEnvExample(projectName, plan));
	writeText(join(targetDir, '.gitignore'), renderGitignore());
	writeText(join(targetDir, 'package.json'), renderPackageJson(projectName, { ...options, plan }));
	writeText(join(targetDir, 'README.md'), renderReadme(projectName, plan, options.starterVersion));

	if (decisions.apiDocs) {
		writeText(join(targetDir, 'docs/API.md'), renderApiDocs(projectName, plan));
	} else {
		removeIfExists(join(targetDir, 'docs/API.md'));
	}

	writeText(join(targetDir, 'strata.layers.json'), renderLayersManifest(projectName, plan));
	writeText(join(targetDir, 'tests/http.test.ts'), renderHttpTest(plan));

	if (plan.layers.ci === 'github') {
		writeText(join(targetDir, CI_WORKFLOW), renderCiWorkflow(projectName, plan));
	} else {
		removeIfExists(join(targetDir, CI_WORKFLOW));
	}

	writeText(join(targetDir, 'Dockerfile'), renderDockerfile());
	writeText(join(targetDir, '.dockerignore'), renderDockerignore());

	const compose = renderDockerCompose(projectName, plan);

	if (compose) {
		writeText(join(targetDir, 'docker-compose.yml'), compose);
	} else {
		removeIfExists(join(targetDir, 'docker-compose.yml'));
	}

	const postgresInit = renderPostgresAppRoleInitSql(projectName, plan);

	// Compose mounts this one file as its init script; rerun it by hand on an existing volume.
	writeText(join(targetDir, POSTGRES_ROLE_SCRIPT), postgresInit);

	writeText(join(src, 'config/app.ts'), renderConfigTs(plan, projectName));
	writeText(join(src, 'config/auth.ts'), renderAuthConfig(plan));
	writeText(join(src, 'bootstrap/server.ts'), renderServerTs());
	writeText(join(targetDir, 'strata.config.ts'), renderStrataConfigTs());
	writeText(join(src, 'bootstrap/database.ts'), renderDatabaseTs(projectName, plan));

	writeText(join(src, 'bootstrap/ensureDatabase.ts'), renderEnsureDatabaseTs(projectName, plan));

	writeText(join(src, 'bootstrap/createApp.ts'), renderCreateAppTs(plan));
	writeText(join(src, 'bootstrap/schedule.ts'), renderScheduleTs(plan));
	writeText(join(src, 'cli/register.ts'), renderCliRegisterTs());
	const initialAdminMigration = renderInitialAdminMigration(plan);

	if (initialAdminMigration) {
		writeText(join(src, 'db/migrations/0004_initial_admin_provisioning.ts'), initialAdminMigration);
	} else {
		removeIfExists(join(src, 'db/migrations/0004_initial_admin_provisioning.ts'));
	}

	writeText(
		join(src, `db/migrations/${encryptionRotationMigrationName}.ts`),
		renderEncryptionRotationMigration(plan),
	);

	writeText(join(src, 'outbox/registry.ts'), renderOutboxRegistryTs(plan));
	writeText(join(src, 'bootstrap/auth.ts'), renderAuthProvider(plan));

	writeText(join(src, 'models/User.ts'), renderUserModel(plan));
	writeText(join(src, 'db/factories/UserFactory.ts'), renderUserFactory(plan));
	writeText(join(src, 'models/AuthOneTimeToken.ts'), renderAuthOneTimeTokenModel());

	if (decisions.token) {
		writeText(join(src, 'models/ApiToken.ts'), renderApiTokenModel(plan));
	} else {
		removeIfExists(join(src, 'models/ApiToken.ts'));
	}

	writeText(join(src, 'policies/register.ts'), renderPoliciesRegisterTs());
	writeText(join(src, 'models/register.ts'), renderModelsRegister(plan));

	if (decisions.rls) {
		writeText(join(src, 'db/runtimeGrants.ts'), renderRuntimeGrantsTs(plan));
	} else {
		removeIfExists(join(src, 'db/runtimeGrants.ts'));
	}

	writeText(join(src, 'db/migrations/0001_starter_schema.ts'), renderStarterSchemaMigration(plan));
	writeText(join(src, 'db/migrations/0005_outbox.ts'), renderOutboxMigration(plan));

	writeText(join(src, 'db/migrations/0006_account_state.ts'), renderAccountStateMigration(plan));
	writeText(
		join(src, 'db/migrations/0008_auth_credential_indexes.ts'),
		renderAuthCredentialIndexesMigration(plan),
	);

	const webhooksMigration = renderWebhooksMigration(plan);

	const webhooksName = webhookMigrationName(plan);

	if (webhooksMigration && webhooksName) {
		writeText(join(src, `db/migrations/${webhooksName}.ts`), webhooksMigration);
	}

	const billingMigration = renderBillingMigration(plan);

	const billingName = billingMigrationName(plan);

	if (billingMigration && billingName) {
		writeText(join(src, `db/migrations/${billingName}.ts`), billingMigration);
	}

	writeText(join(src, 'db/seed.ts'), renderSeedTs(plan));
	for (const [path, source] of Object.entries(renderHttpFiles(plan))) {
		writeText(join(src, path), source);
	}

	writeText(join(src, 'bootstrap/authDirectory.ts'), renderAuthDirectory(plan));

	if (layers.extras.billing) {
		writeText(join(src, 'billing/applyStripeWebhook.ts'), renderApplyStripeWebhook(plan));
	} else {
		removeIfExists(join(src, 'billing/applyStripeWebhook.ts'));
	}

	if (layers.extras.webhooks) {
		writeText(join(src, 'jobs/dispatchOutboundWebhookJob.ts'), renderDispatchOutboundWebhookJob());
		writeText(join(src, 'webhooks/dispatchWebhook.ts'), renderDispatchWebhook());
	} else {
		removeIfExists(join(src, 'jobs/dispatchOutboundWebhookJob.ts'));
		removeIfExists(join(src, 'webhooks/dispatchWebhook.ts'));
	}

	if (decisions.serverViews) {
		writeText(join(targetDir, 'public/assets/site.css'), renderSiteCss());

		if (plan.layers.passkeys) {
			writeText(join(targetDir, 'public/assets/passkeys.js'), renderPasskeyBrowser());
		}

		for (const [path, source] of Object.entries(renderReactPages(plan, projectName))) {
			writeText(join(targetDir, path), source);
		}
	}

	mkdirSync(join(targetDir, 'storage'), { recursive: true });
	writeText(join(targetDir, 'storage/.gitkeep'), '');
}

function printNextSteps(
	projectName: string,
	plan: StarterFeaturePlan,
	compose: boolean,
	cdTarget = projectName,
): void {
	const layers = plan.layers;

	const dockerOn = plan.services.docker;

	const neededTools = plan.services.required;

	const localOn = plan.services.local;

	const dockerSummary =
		dockerOn.length > 0 ? dockerOn.join('+') : neededTools.length === 0 ? 'none' : 'local';

	console.log(`\nCreated Strata app in ${projectName}/\n`);
	console.log(
		`frontend=${layers.frontend}  db=postgres  auth=${layers.auth}  docker=${dockerSummary}`,
	);
	console.log('\nNext steps:');

	if (cdTarget !== '.') {
		console.log(`  cd ${cdTarget}`);
	}

	console.log(
		'  Review .env for local services and provider credentials (private keys are ready).',
	);

	if (compose) {
		console.log(`  ${plan.decisions.composeUpCommand}`);
	}

	if (dockerOn.includes('adminer')) {
		console.log('  Adminer: http://localhost:8080');
	}

	if (localOn.length > 0) {
		console.log(`  Point env at local ${localOn.join(', ')} (see README).`);
	}

	console.log('  bun install');

	console.log(
		plan.decisions.rls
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

function generateProject(options: GenerateOptions, formatter?: 'bun'): StarterFeaturePlan {
	assertProjectName(options.projectName);
	const plan = compileStarterFeatures(options.layers);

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
		writeGeneratedFiles({ ...options, layers: plan.layers }, plan);
		for (const artifact of plan.artifacts) {
			if (!lstatSync(join(options.targetDir, artifact)).isFile()) {
				throw new Error(`Feature plan artifact was not rendered: ${artifact}`);
			}
		}

		const inventory = (directory: string, prefix = ''): string[] =>
			readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
				const path = prefix ? `${prefix}/${entry.name}` : entry.name;

				if (!prefix && adopted?.has(entry.name)) {
					return [];
				}

				return entry.isDirectory() ? inventory(join(directory, entry.name), path) : [path];
			});

		writeText(
			join(options.targetDir, '.strata/generator.json'),
			JSON.stringify(
				{
					version: plan.version,
					starter: options.starterVersion ?? STARTER_VERSION,
					formatter,
					emittedArtifacts: [
						...new Set([...inventory(options.targetDir), '.strata/generator.json']),
					].sort(),
				},
				null,
				2,
			),
		);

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

	return plan;
}

async function runCreateStrata(argv: string[], cwd = process.cwd()): Promise<number> {
	let flags: ParsedFlags;

	try {
		const [command] = argv;

		if (command === 'upgrade:plan' || command === 'upgrade:diff' || command === 'upgrade:adopt') {
			if (command === 'upgrade:adopt') {
				if (argv.length !== 2 || argv[1] !== '--apply') {
					throw new Error(
						'Review upgrade:plan and upgrade:diff, then run upgrade:adopt --apply in the project directory.',
					);
				}
			} else if (argv.length !== 1) {
				throw new Error(`Run ${command} from the project directory without options.`);
			}

			const { projectName, sourceVersion, adoptedStarter, flags, prototype, layers } =
				readUpgradePlan(cwd);

			assertProjectName(projectName);

			if (command === 'upgrade:adopt') {
				const changed = adoptStarter(
					cwd,
					{ projectName, layers, templateRoot: resolveTemplateRoot() },
					generateProject,
				);

				console.log(
					changed
						? `Recorded ${STARTER_VERSION} as the capability installer baseline in .strata/generator.json.`
						: `The capability installer baseline is already ${STARTER_VERSION}.`,
				);

				return 0;
			}

			if (command === 'upgrade:diff') {
				const changes = compareStarter(cwd, (targetDir) =>
					generateProject(
						{ projectName, targetDir, layers, templateRoot: resolveTemplateRoot() },
						'bun',
					),
				);

				console.log(changes.length ? changes.join('\n') : 'No starter file differences.');

				return 0;
			}

			console.log(
				`Generated with create-strata ${sourceVersion}. ${adoptedStarter ? `Capability installer baseline: ${adoptedStarter}. ` : ''}Reference starter: ${STARTER_VERSION}.`,
			);
			console.log(
				prototype
					? 'Start with a fresh project and database. Review the current account and MFA defaults before porting application code and data.'
					: 'Generate a reference app in a scratch directory to review starter changes.',
			);
			console.log(
				`bunx create-strata@${STARTER_VERSION} ../strata-reference-${STARTER_VERSION}/${projectName} ${flags.join(' ')}`,
			);

			return 0;
		}

		if (command?.startsWith('install:')) {
			if (argv.length !== 1) {
				throw new Error('Run the installer without options in the project directory.');
			}

			const files = installCapability(cwd, command, resolveTemplateRoot(), generateProject);

			if (files.length === 0) {
				console.log('Capability already installed.');
			} else {
				console.log(files.join('\n'));

				if (files.includes('.env')) {
					console.log('Added new settings to .env with fresh local values.');
				}

				console.log('Review .env and .env.example, run bun install and bun run db:migrate.');
			}

			return 0;
		}

		flags = parseCreateStrataArgs(argv);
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
		const target = flags.projectName;

		const explicitPath =
			target && (target.startsWith('./') || target.startsWith('../') || isAbsolute(target));

		if (!explicitPath && existsSync(join(cwd, '.strata/generator.json'))) {
			throw new Error(
				'This directory is already a Strata project. Use upgrade:plan or install:*, or give an explicit path for a new app.',
			);
		}

		const plan = await resolveStarterPlan(flags);

		const { projectName, targetDir } = resolveProjectTarget(plan.projectName, cwd);

		const features = generateProject(
			{
				projectName,
				targetDir,
				layers: plan.layers,
				templateRoot: resolveTemplateRoot(),
			},
			'bun',
		);

		createProjectEnvironment(targetDir, projectName, features);

		printNextSteps(projectName, features, features.services.docker.length > 0, plan.projectName);

		return 0;
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);

		return 1;
	}
}

export {
	generateProject,
	printNextSteps,
	resolveProjectTarget,
	resolveTemplateRoot,
	runCreateStrata,
	starterPackageRoot,
};
