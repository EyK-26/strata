import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { SUPPORTED_BUN_VERSION } from './bunRuntime.ts';
import {
	applyGeneratedModes,
	copyTree,
	formatGeneratedTree,
	removeIfExists,
	writeText,
} from './copy.ts';
import { createProjectEnvironment } from './createEnvironment.ts';
import { usesComposePostgres } from './databaseDefaults.ts';
import { compileStarterFeatures, type StarterFeaturePlan } from './featurePlan.ts';
import { installCapability } from './installCapability.ts';
import type { ParsedFlags } from './parseArgs.ts';
import { parseCreateStrataArgs, usage } from './parseArgs.ts';
import { resolveStarterPlan } from './prompt.ts';
import { renderAgentInstructions } from './renderAgentInstructions.ts';
import {
	renderAuthConfig,
	renderAuthDirectory,
	renderAuthProvider,
	renderPendingMfaTs,
} from './renderAuth.ts';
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
import { renderCliRegisterTs } from './renderCli.ts';
import {
	credentialIntegrityMigrationName,
	renderCredentialIntegrityMigration,
} from './renderCredentialIntegrityMigration.ts';
import { renderDatabaseTs, renderEnsureDatabaseTs } from './renderDatabase.ts';
import { renderDockerCompose, renderDockerfile, renderDockerignore } from './renderDocker.ts';
import {
	emailLookupMigrationName,
	renderEmailLookupMigration,
} from './renderEmailLookupMigration.ts';
import {
	encryptionRotationMigrationName,
	renderEncryptionRotationCommand,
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
import {
	failedJobStorageMigrationName,
	renderFailedJobStorageMigration,
} from './renderFailedJobStorageMigration.ts';
import { renderHttpFiles } from './renderHttp.ts';
import { renderInitialAdminCommand, renderInitialAdminMigration } from './renderInitialAdmin.ts';
import {
	billingMigrationName,
	renderApplyStripeWebhook,
	renderBillingMigration,
	renderDispatchOutboundWebhookJob,
	renderDispatchWebhook,
	renderWebhooksMigration,
	webhookMigrationName,
} from './renderIntegrations.ts';
import {
	renderAccountStateMigration,
	renderAuthCredentialIndexesMigration,
	renderFreshTs,
	renderMigrateTs,
	renderMigrationRuntimeTs,
	renderOutboxMigration,
	renderRollbackTs,
	renderSeedTs,
	renderStarterSchemaMigration,
	renderStatusTs,
} from './renderMigrations.ts';
import {
	renderApiTokenModel,
	renderAuthOneTimeTokenModel,
	renderModelsRegister,
	renderUserFactory,
	renderUserModel,
} from './renderModels.ts';
import { renderPasskeyBrowser } from './renderPasskeys.ts';
import {
	auditWidthMigrationName,
	outboxRetentionMigrationName,
	renderAuditWidthMigration,
	renderOutboxRetentionMigration,
} from './renderStorageMigrations.ts';
import { renderHttpTest } from './renderTesting.ts';
import {
	renderWorkTrackerDomain,
	renderWorkTrackerGuide,
	renderWorkTrackerMigration,
	renderWorkTrackerModels,
} from './renderWorkTracker.ts';
import type { GenerateOptions } from './types.ts';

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
	writeText(
		join(targetDir, 'README.md'),
		renderReadme(projectName, plan, {
			inRepoExample: options.inRepoExample,
			dogfood: options.dogfood,
		}),
	);

	if (decisions.apiDocs) {
		writeText(join(targetDir, 'docs/API.md'), renderApiDocs(projectName, plan));
	} else {
		removeIfExists(join(targetDir, 'docs/API.md'));
	}

	writeText(join(targetDir, 'strata.layers.json'), renderLayersManifest(projectName, plan));
	writeText(join(targetDir, 'tests/http.test.ts'), renderHttpTest(plan));

	writeText(join(targetDir, 'Dockerfile'), renderDockerfile());
	writeText(join(targetDir, '.dockerignore'), renderDockerignore());

	const compose = renderDockerCompose(projectName, plan);

	if (compose) {
		writeText(join(targetDir, 'docker-compose.yml'), compose);
	} else {
		removeIfExists(join(targetDir, 'docker-compose.yml'));
	}

	const postgresInit = renderPostgresAppRoleInitSql(projectName, plan);

	writeText(join(targetDir, 'db/ensure-postgres-app-role.sql'), postgresInit);

	if (usesComposePostgres(plan)) {
		writeText(join(targetDir, 'docker/postgres-init/01-strata-app-role.sql'), postgresInit);
	} else {
		removeIfExists(join(targetDir, 'docker/postgres-init'));
	}

	writeText(join(src, 'config/app.ts'), renderConfigTs(plan, projectName));
	writeText(join(src, 'config/auth.ts'), renderAuthConfig(plan));
	writeText(join(src, 'bootstrap/server.ts'), renderServerTs());
	writeText(join(targetDir, 'strata.config.ts'), renderStrataConfigTs());
	writeText(join(src, 'bootstrap/database.ts'), renderDatabaseTs(projectName, plan));

	writeText(join(src, 'bootstrap/ensureDatabase.ts'), renderEnsureDatabaseTs(projectName, plan));

	writeText(join(src, 'bootstrap/createApp.ts'), renderCreateAppTs(plan));
	writeText(join(src, 'bootstrap/schedule.ts'), renderScheduleTs(plan));
	writeText(join(src, 'cli/register.ts'), renderCliRegisterTs(plan));
	const initialAdminCommand = renderInitialAdminCommand(plan);

	const initialAdminMigration = renderInitialAdminMigration(plan);

	if (initialAdminCommand && initialAdminMigration) {
		writeText(join(src, 'cli/initialAdmin.ts'), initialAdminCommand);
		writeText(join(src, 'db/migrations/0004_initial_admin_provisioning.ts'), initialAdminMigration);
	} else {
		removeIfExists(join(src, 'cli/initialAdmin.ts'));
		removeIfExists(join(src, 'db/migrations/0004_initial_admin_provisioning.ts'));
	}

	const encryptionRotationCommand = renderEncryptionRotationCommand(plan);

	const encryptionRotationMigration = renderEncryptionRotationMigration(plan);

	if (encryptionRotationCommand && encryptionRotationMigration) {
		writeText(join(src, 'cli/encryptionRotation.ts'), encryptionRotationCommand);
		writeText(
			join(src, `db/migrations/${encryptionRotationMigrationName}.ts`),
			encryptionRotationMigration,
		);
	} else {
		removeIfExists(join(src, 'cli/encryptionRotation.ts'));
		removeIfExists(join(src, `db/migrations/${encryptionRotationMigrationName}.ts`));
	}

	writeText(join(src, 'outbox/registry.ts'), renderOutboxRegistryTs(plan));
	writeText(join(src, 'bootstrap/auth.ts'), renderAuthProvider(plan));

	if (decisions.users) {
		writeText(join(src, 'models/User.ts'), renderUserModel(plan));
		writeText(join(src, 'db/factories/UserFactory.ts'), renderUserFactory(plan));
		writeText(join(src, 'models/AuthOneTimeToken.ts'), renderAuthOneTimeTokenModel());
	} else {
		removeIfExists(join(src, 'models/User.ts'));
		removeIfExists(join(src, 'db/factories/UserFactory.ts'));
		removeIfExists(join(src, 'models/AuthOneTimeToken.ts'));
	}

	if (decisions.token) {
		writeText(join(src, 'models/ApiToken.ts'), renderApiTokenModel(plan));
	} else {
		removeIfExists(join(src, 'models/ApiToken.ts'));
	}

	writeText(join(src, 'policies/register.ts'), renderPoliciesRegisterTs());
	writeText(join(src, 'models/register.ts'), renderModelsRegister(plan));
	writeText(join(src, 'db/migrate.ts'), renderMigrateTs(plan));
	writeText(join(src, 'db/migrationRuntime.ts'), renderMigrationRuntimeTs(plan));
	writeText(join(src, 'db/migrations/0001_starter_schema.ts'), renderStarterSchemaMigration(plan));
	writeText(join(src, 'db/migrations/0005_outbox.ts'), renderOutboxMigration(plan));
	writeText(
		join(src, `db/migrations/${failedJobStorageMigrationName}.ts`),
		renderFailedJobStorageMigration(),
	);
	writeText(join(src, `db/migrations/${auditWidthMigrationName}.ts`), renderAuditWidthMigration());
	writeText(
		join(src, `db/migrations/${outboxRetentionMigrationName}.ts`),
		renderOutboxRetentionMigration(),
	);

	if (decisions.users) {
		writeText(join(src, 'db/migrations/0006_account_state.ts'), renderAccountStateMigration(plan));
		writeText(
			join(src, 'db/migrations/0008_auth_credential_indexes.ts'),
			renderAuthCredentialIndexesMigration(plan),
		);
		writeText(
			join(src, `db/migrations/${credentialIntegrityMigrationName}.ts`),
			renderCredentialIntegrityMigration(plan),
		);
		writeText(
			join(src, `db/migrations/${emailLookupMigrationName}.ts`),
			renderEmailLookupMigration(plan),
		);
	} else {
		removeIfExists(join(src, 'db/migrations/0006_account_state.ts'));
		removeIfExists(join(src, 'db/migrations/0008_auth_credential_indexes.ts'));
		removeIfExists(join(src, `db/migrations/${credentialIntegrityMigrationName}.ts`));
		removeIfExists(join(src, `db/migrations/${emailLookupMigrationName}.ts`));
	}

	removeIfExists(join(src, 'db/migrations/0002_webhooks_schema.ts'));
	removeIfExists(join(src, 'db/migrations/0002_billing_schema.ts'));
	removeIfExists(join(src, 'db/migrations/0003_billing_schema.ts'));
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

	writeText(join(src, 'db/fresh.ts'), renderFreshTs());
	writeText(join(src, 'db/seed.ts'), renderSeedTs());
	writeText(join(src, 'db/status.ts'), renderStatusTs());
	writeText(join(src, 'db/rollback.ts'), renderRollbackTs());
	for (const [path, source] of Object.entries(renderHttpFiles(plan))) {
		writeText(join(src, path), source);
	}

	const directory = renderAuthDirectory(plan);

	if (directory) {
		writeText(join(src, 'bootstrap/authDirectory.ts'), directory);
	}

	if (layers.extras.billing) {
		writeText(join(src, 'billing/applyStripeWebhook.ts'), renderApplyStripeWebhook());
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

	if (decisions.pendingMfa) {
		writeText(join(src, 'bootstrap/pendingMfa.ts'), renderPendingMfaTs());
	} else {
		removeIfExists(join(src, 'bootstrap/pendingMfa.ts'));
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

	if (decisions.workTracker) {
		writeText(join(targetDir, 'docs/WORK_TRACKER.md'), renderWorkTrackerGuide());
		const readmePath = join(targetDir, 'README.md');

		writeText(
			readmePath,
			readFileSync(readmePath, 'utf8') +
				'\n## Work tracker reference\n\nOpen `/work` after signing in to the server app. See [the reference workflow](docs/WORK_TRACKER.md) for roles, API actions and the durable worker.\n',
		);
		writeText(join(src, 'domain/workTracker.ts'), renderWorkTrackerDomain());
		writeText(join(src, 'models/workTracker.ts'), renderWorkTrackerModels());

		writeText(join(src, 'db/migrations/0007_work_tracker.ts'), renderWorkTrackerMigration(plan));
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

	console.log('  bun run db:migrate');

	if (plan.decisions.rls) {
		console.log('  On a fresh database, create workspace 1 as shown in README.md under "Run it".');
	}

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
	const plan = compileStarterFeatures(options.layers, options.reference);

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

		if (command?.startsWith('install:')) {
			if (argv.length !== 1) {
				throw new Error('Run the installer without options in the project directory.');
			}

			const files = installCapability(cwd, command, resolveTemplateRoot(), generateProject);

			if (files.length === 0) {
				console.log('Capability already installed.');
			} else {
				console.log(files.join('\n'));
				console.log('Review .env.example, configure .env, run bun install and bun run db:migrate.');
			}

			return 0;
		}

		flags = parseCreateStrataArgs(argv);
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);

		return 1;
	}

	if (flags.help) {
		console.log(usage());

		return 0;
	}

	try {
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
