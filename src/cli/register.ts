import type {
	CommandContract,
	CommandContracts,
	StrataCommandLoader,
	StrataCommandMap,
} from '@getstrata/cli';

const newValues = ['--frontend', '--tenancy', '--cache', '--queue', '--mail', '--docker-services'];

const newInPlaceValues = ['--template', '--env'];

/**
 * create-strata's options, copied because the starter exports no list of them. The removed
 * --database, --auth, --no-mfa and --no-email-verification stay accepted here so that the
 * starter explains their removal instead of this CLI reporting an unknown option.
 * tests/unit/cli/referenceNewOptions.test.ts keeps the copy equal to what the starter parses.
 */
const newFlags = [
	'-y',
	'--yes',
	'--no-interactive',
	'--docker',
	'--no-docker',
	'--extras',
	'--corporate',
	'--passkeys',
	'--registration',
	'--no-registration',
	'--api-tokens',
	'--mfa',
	'--email-verification',
	...['scim', 'metrics', 'oauth-github', 'oidc', 'saml', 'billing', 'webhooks'].flatMap((name) => [
		`--${name}`,
		`--no-${name}`,
	]),
];

const ROLLBACK_USAGE =
	'[--force]\nOutside local, development and test environments, --force confirms the rollback.';

/** A command of this repository's CLI; a contract replaces the published one of the same name. */
interface RepositoryCommand {
	readonly load: StrataCommandLoader;
	readonly contract?: CommandContract;
}

/** The commands this repository registers in place of, or next to, the published CLI's. */
const definitions: Readonly<Record<string, RepositoryCommand>> = {
	new: {
		load: async () => (await import('./commands/new.ts')).newCommand,
		contract: {
			description: 'Create an application; existing output paths are refused',
			usage:
				'[app-name] [options]\nIn-place options: --frontend api|react, --template api|react, --env <file>.\nRun bunx create-strata --help to see project options.',
			flags: [...newFlags, '--no-mfa', '--no-email-verification'],
			values: [...newValues, ...newInPlaceValues, '--database', '--auth'],
			inline: [...newValues, ...newInPlaceValues, '--database', '--auth'],
			maxPositionals: 1,
		},
	},
	migrate: { load: async () => (await import('./commands/migrate.ts')).migrateCommand },
	'migrate:status': {
		load: async () => (await import('./commands/migrateStatus.ts')).migrateStatusCommand,
	},
	'migrate:fresh': {
		load: async () => (await import('./commands/migrateFresh.ts')).migrateFreshCommand,
	},
	rollback: {
		load: async () => (await import('./commands/rollback.ts')).rollbackCommand,
		contract: {
			description:
				'Roll back the most recent migration batch; requires --force outside local and test',
			usage: ROLLBACK_USAGE,
			flags: ['--force'],
			confirmOutsideLocal: true,
		},
	},
	seed: {
		load: async () => (await import('./commands/seed.ts')).seedCommand,
		contract: { description: 'Run the application seed entry' },
	},
	'queue:work': { load: async () => (await import('./commands/queueWork.ts')).queueWorkCommand },
	'queue:failed': {
		load: async () => (await import('./commands/queueFailed.ts')).queueFailedCommand,
	},
	'queue:retry': {
		load: async () => (await import('./commands/queueFailed.ts')).queueRetryCommand,
	},
	'queue:flush-failed': {
		load: async () => (await import('./commands/queueFailed.ts')).queueFlushFailedCommand,
	},
	'queue:quarantined': {
		load: async () => (await import('./commands/queueQuarantine.ts')).queueQuarantinedCommand,
	},
	'queue:forget-quarantined': {
		load: async () => (await import('./commands/queueQuarantine.ts')).queueForgetQuarantinedCommand,
	},
	'queue:flush-quarantined': {
		load: async () => (await import('./commands/queueQuarantine.ts')).queueFlushQuarantinedCommand,
	},
	'queue:recover-quarantined': {
		load: async () =>
			(await import('./commands/queueQuarantine.ts')).queueRecoverQuarantinedCommand,
	},
	'route:list': {
		load: async () => (await import('./commands/routeList.ts')).routeListCommand,
		contract: { description: 'List registered HTTP routes' },
	},
	'openapi:generate': {
		load: async () => (await import('./commands/openapiGenerate.ts')).openapiGenerateCommand,
	},
	'openapi:validate': {
		load: async () => (await import('./commands/openapiValidate.ts')).openapiValidateCommand,
	},
	'openapi:check': {
		load: async () => (await import('./commands/openapiCheck.ts')).openapiCheckCommand,
	},
	'sdk:generate': {
		load: async () => (await import('./commands/sdkGenerate.ts')).sdkGenerateCommand,
		contract: { description: 'Generate a client SDK from OpenAPI' },
	},
	'schedule:run': {
		load: async () => {
			const { scheduleRunCommand } = await import('./commands/scheduleRun.ts');

			return () => scheduleRunCommand();
		},
	},
	'schedule:install': {
		load: async () => (await import('./commands/scheduleInstall.ts')).scheduleInstallCommand,
		contract: { description: 'Install the scheduler cron entry' },
	},
	'schedule:uninstall': {
		load: async () => (await import('./commands/scheduleUninstall.ts')).scheduleUninstallCommand,
		contract: { description: 'Remove the scheduler cron entry' },
	},
	shell: {
		load: async () => (await import('./commands/shell.ts')).shellCommand,
		contract: { description: 'Interactive application console' },
	},
	'secrets:check': {
		load: async () => (await import('./commands/secretsCheck.ts')).secretsCheckCommand,
	},
	tinker: {
		load: async () => (await import('./commands/tinker.ts')).tinkerCommand,
		contract: { description: 'Interactive application console' },
	},
};

const commands: StrataCommandMap = Object.fromEntries(
	Object.entries(definitions).map(([name, { load }]) => [name, load]),
);

/** Help and argument contracts for the commands only this repository's CLI registers. */
const contracts: CommandContracts = Object.fromEntries(
	Object.entries(definitions).flatMap(([name, { contract }]) =>
		contract ? [[name, contract]] : [],
	),
);

export { commands, contracts };
