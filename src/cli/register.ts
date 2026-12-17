import type { CommandContracts, StrataCommandMap } from '@getstrata/cli';

const commands: StrataCommandMap = {
	help: async () => (await import('./commands/help.ts')).helpCommand,
	new: async () => (await import('./commands/new.ts')).newCommand,
	migrate: async () => (await import('./commands/migrate.ts')).migrateCommand,
	'migrate:status': async () => (await import('./commands/migrateStatus.ts')).migrateStatusCommand,
	'migrate:fresh': async () => (await import('./commands/migrateFresh.ts')).migrateFreshCommand,
	rollback: async () => (await import('./commands/rollback.ts')).rollbackCommand,
	seed: async () => (await import('./commands/seed.ts')).seedCommand,
	'make:migration': async () => (await import('./commands/makeMigration.ts')).makeMigrationCommand,
	'make:module': async () => (await import('./commands/makeModule.ts')).makeModuleCommand,
	'make:controller': async () => (await import('@getstrata/cli/scaffold')).makeControllerCommand,
	'make:model': async () => (await import('@getstrata/cli/scaffold')).makeModelCommand,
	'make:view': async () => (await import('@getstrata/cli/scaffold')).makeViewCommand,
	'make:policy': async () => (await import('./commands/makePolicy.ts')).makePolicyCommand,
	'make:job': async () => (await import('./commands/makeJob.ts')).makeJobCommand,
	'make:listener': async () => (await import('./commands/makeListener.ts')).makeListenerCommand,
	'make:request': async () => (await import('./commands/makeRequest.ts')).makeRequestCommand,
	'make:factory': async () => (await import('./commands/makeFactory.ts')).makeFactoryCommand,
	'queue:work': async () => (await import('./commands/queueWork.ts')).queueWorkCommand,
	'queue:failed': async () => (await import('./commands/queueFailed.ts')).queueFailedCommand,
	'queue:retry': async () => (await import('./commands/queueFailed.ts')).queueRetryCommand,
	'queue:flush-failed': async () =>
		(await import('./commands/queueFailed.ts')).queueFlushFailedCommand,
	'queue:quarantined': async () =>
		(await import('./commands/queueQuarantine.ts')).queueQuarantinedCommand,
	'queue:forget-quarantined': async () =>
		(await import('./commands/queueQuarantine.ts')).queueForgetQuarantinedCommand,
	'queue:flush-quarantined': async () =>
		(await import('./commands/queueQuarantine.ts')).queueFlushQuarantinedCommand,
	'queue:recover-quarantined': async () =>
		(await import('./commands/queueQuarantine.ts')).queueRecoverQuarantinedCommand,
	'route:list': async () => (await import('./commands/routeList.ts')).routeListCommand,
	'openapi:generate': async () =>
		(await import('./commands/openapiGenerate.ts')).openapiGenerateCommand,
	'openapi:validate': async () =>
		(await import('./commands/openapiValidate.ts')).openapiValidateCommand,
	'openapi:check': async () => (await import('./commands/openapiCheck.ts')).openapiCheckCommand,
	'sdk:generate': async () => (await import('./commands/sdkGenerate.ts')).sdkGenerateCommand,
	'schedule:run': async () => {
		const { scheduleRunCommand } = await import('./commands/scheduleRun.ts');

		return () => scheduleRunCommand();
	},
	'schedule:install': async () =>
		(await import('./commands/scheduleInstall.ts')).scheduleInstallCommand,
	'schedule:uninstall': async () =>
		(await import('./commands/scheduleUninstall.ts')).scheduleUninstallCommand,
	shell: async () => (await import('./commands/shell.ts')).shellCommand,
	'secrets:check': async () => (await import('./commands/secretsCheck.ts')).secretsCheckCommand,
	tinker: async () => (await import('./commands/tinker.ts')).tinkerCommand,
};

const newValues = ['--frontend', '--tenancy', '--cache', '--queue', '--mail', '--docker-services'];

const newInPlaceValues = ['--template', '--env'];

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

/** Help and argument contracts for the commands only this repository's CLI registers. */
const contracts: CommandContracts = {
	new: {
		description: 'Create an application; existing output paths are refused',
		usage:
			'[app-name] [options]\nIn-place options: --frontend api|react, --template api|react, --env <file>.\nRun bunx create-strata --help to see project options.',
		flags: [...newFlags, '--no-mfa', '--no-email-verification'],
		values: [...newValues, ...newInPlaceValues, '--database', '--auth'],
		inline: [...newValues, ...newInPlaceValues, '--database', '--auth'],
		maxPositionals: 1,
	},
	rollback: {
		description:
			'Roll back the most recent migration batch; requires --force outside local and test',
		usage:
			'[--force]\nOutside local, development and test environments, --force confirms the rollback.',
		flags: ['--force'],
		confirmOutsideLocal: true,
	},
	seed: { description: 'Run the application seed entry' },
	tinker: { description: 'Interactive application console' },
	shell: { description: 'Interactive application console' },
	'route:list': { description: 'List registered HTTP routes' },
	'sdk:generate': { description: 'Generate a client SDK from OpenAPI' },
	'schedule:install': { description: 'Install the scheduler cron entry' },
	'schedule:uninstall': { description: 'Remove the scheduler cron entry' },
};

export { commands, contracts };
