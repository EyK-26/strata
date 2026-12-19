import type {
	CommandContract,
	CommandContracts,
	StrataCommandLoader,
	StrataCommandMap,
} from '@getstrata/cli';

const ROLLBACK_USAGE =
	'[--force]\nOutside local, development and test environments, --force confirms the rollback.';

/** A command of this repository's CLI; a contract replaces the published one of the same name. */
interface RepositoryCommand {
	readonly load: StrataCommandLoader;
	readonly contract?: CommandContract;
}

/** The commands this repository registers in place of, or next to, the published CLI's. */
const definitions: Readonly<Record<string, RepositoryCommand>> = {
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
	'openapi:check': {
		load: async () => (await import('./commands/openapiCheck.ts')).openapiCheckCommand,
	},
	'schedule:list': {
		load: async () => {
			const { scheduleRunCommand } = await import('./commands/scheduleRun.ts');

			return () => scheduleRunCommand(undefined, true);
		},
	},
	'schedule:run': {
		load: async () => {
			const { scheduleRunCommand } = await import('./commands/scheduleRun.ts');

			return () => scheduleRunCommand();
		},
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
