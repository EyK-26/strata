import { pathToFileURL } from 'node:url';

import type { ApplicationRuntime } from './applicationCommands.ts';
import { devCommand } from './commands/dev.ts';
import { migrateCommand, migrateFreshCommand } from './commands/migrate.ts';
import { runCommand } from './commands/run.ts';
import { secretsCheckCommand } from './commands/secretsCheck.ts';
import { startCommand } from './commands/start.ts';
import { envInitCommand } from './environmentFile.ts';
import { SCAFFOLD_DEFINITIONS } from './scaffold/definitions.ts';
import type {
	CommandContract,
	CommandContracts,
	StrataAppConfig,
	StrataCommandLoader,
	StrataCommandMap,
} from './types.ts';

/** A strata.config.ts entry whose presence registers a command; the handler receives its path. */
type CommandEntry = 'migrate' | 'fresh' | 'migrateStatus' | 'rollback' | 'schedule';

/**
 * One command of the published CLI: its name, help text and argument contract, how it runs and
 * where its handler comes from. Dispatch, argument parsing and help all read these records.
 */
type CommandDefinition = CommandContract & { readonly name: string } & (
		| {
				/** Lists this invocation's commands, without the preload; applications cannot replace it. */
				readonly mode: 'help';
		  }
		| {
				/** The CLI's own command; it runs after the application preload. */
				readonly mode: 'cli';
				readonly entry?: Exclude<CommandEntry, 'schedule'>;
				readonly handler: (app: StrataAppConfig, entry: string) => StrataCommandLoader;
		  }
		| ScaffoldDefinition
		| {
				/** Boots the application that strata.config.ts names in `application`. */
				readonly mode: 'application';
				readonly entry?: 'schedule';
				readonly handler: (runtime: ApplicationRuntime, entry: string) => StrataCommandLoader;
		  }
		| {
				/** The generated application registers it; the CLI documents and validates it. */
				readonly mode: 'generated';
		  }
	);

/** Writes application files from a template; registered in every application. */
type ScaffoldDefinition = CommandContract & {
	readonly name: string;
	readonly mode: 'scaffold';
	readonly handler: StrataCommandLoader;
};

const ROLLBACK_USAGE =
	'[--force]\nOutside local, development and test environments, --force confirms the rollback.';

/** Runs the migration-status or rollback entry and closes it. */
function migrationEntry(name: 'migrate:status' | 'migrate:rollback', path: string) {
	const exported = name === 'migrate:rollback' ? 'rollback' : 'status';

	return async () =>
		async (...args: string[]) => {
			if (args.some((arg) => name !== 'migrate:rollback' || arg !== '--force')) {
				throw new Error(
					`${name} takes no arguments${name === 'migrate:rollback' ? ' other than --force' : ''}.`,
				);
			}

			const entry = await import(pathToFileURL(path).href);

			if (typeof entry[exported] !== 'function') {
				throw new Error(`${path} must export ${exported}().`);
			}

			// The arguments were validated against this environment: --force is confirmed.
			const environment = Object.freeze({ ...process.env });

			try {
				await (exported === 'rollback'
					? entry.rollback(environment, { force: args.includes('--force') })
					: entry[exported](environment));
			} finally {
				if (typeof entry.close === 'function') {
					await entry.close();
				}
			}
		};
}

const COMMAND_DEFINITIONS: readonly CommandDefinition[] = [
	{ name: 'help', description: 'List available commands', mode: 'help' },
	{
		name: 'dev',
		description:
			'HTTP dev server; discovery additions restart it; --migrate is opt-in; workers run separately',
		usage: '[--migrate]',
		flags: ['--migrate'],
		mode: 'cli',
		handler:
			(app) =>
			async () =>
			async (...args) => {
				await devCommand(app, args);
			},
	},
	{
		name: 'start',
		description: 'HTTP server; --migrate applies migrations first; workers run separately',
		usage: '[--migrate]',
		flags: ['--migrate'],
		mode: 'cli',
		handler:
			(app) =>
			async () =>
			async (...args) => {
				await startCommand(app, args);
			},
	},
	{
		name: 'run',
		description: 'Run a TypeScript file with the application preload',
		usage: '<file> [script arguments]',
		maxPositionals: 1,
		passThrough: true,
		mode: 'cli',
		handler:
			(app) =>
			async () =>
			async (...args) => {
				await runCommand(app, args);
			},
	},
	{
		name: 'migrate',
		description:
			'Apply pending migrations; --seed also runs the seed entry; --test targets the TEST_* databases',
		usage: '[--seed] [--test]',
		flags: ['--seed', '--test'],
		mode: 'cli',
		entry: 'migrate',
		handler:
			(app) =>
			async () =>
			async (...args) => {
				await migrateCommand(app, args);
			},
	},
	{
		name: 'migrate:status',
		description: 'List applied, pending and missing migration definitions',
		mode: 'cli',
		entry: 'migrateStatus',
		handler: (_app, path) => migrationEntry('migrate:status', path),
	},
	{
		name: 'migrate:rollback',
		description:
			'Roll back the most recent migration batch; requires --force outside local and test',
		usage: ROLLBACK_USAGE,
		flags: ['--force'],
		confirmOutsideLocal: true,
		mode: 'cli',
		entry: 'rollback',
		handler: (_app, path) => migrationEntry('migrate:rollback', path),
	},
	{
		name: 'migrate:fresh',
		description: 'Development/test only: reset and migrate the database; supports --seed',
		usage: '[--seed]',
		flags: ['--seed'],
		optionHint: 'migrate:fresh supports only --seed.',
		mode: 'cli',
		entry: 'fresh',
		handler:
			(app) =>
			async () =>
			async (...args) => {
				await migrateFreshCommand(app, args);
			},
	},
	...SCAFFOLD_DEFINITIONS,
	{
		name: 'queue:work',
		description: 'Poll Redis for queued jobs; requires REDIS_URL',
		mode: 'application',
		handler: (runtime) => runtime.queueWork,
	},
	{
		name: 'outbox:failed',
		description: 'List failed deliveries, optionally limited by a row count',
		usage: '[limit]',
		maxPositionals: 1,
		mode: 'application',
		handler: (runtime) => runtime.outboxFailed,
	},
	{
		name: 'outbox:replay',
		description: 'Requeue one failed delivery by event ID and listener name',
		usage: '[--] <event-id> <listener>',
		maxPositionals: 2,
		literalPositionals: true,
		mode: 'application',
		handler: (runtime) => runtime.outboxReplay,
	},
	{
		name: 'outbox:prune',
		description: 'Delete a bounded batch of completed events past retention',
		usage: '[retention-days] [limit]',
		maxPositionals: 2,
		mode: 'application',
		handler: (runtime) => runtime.outboxPrune,
	},
	{
		name: 'outbox:work',
		description:
			'Poll SQL for durable listener deliveries; requires migrations and registered listeners',
		mode: 'application',
		handler: (runtime) => runtime.outboxWork,
	},
	{
		name: 'queue:failed',
		description: 'List failed jobs',
		mode: 'application',
		handler: (runtime) => runtime.queueFailed,
	},
	{
		name: 'queue:retry',
		description: 'Retry a failed job by id',
		usage: '<id>',
		maxPositionals: 1,
		mode: 'application',
		handler: (runtime) => runtime.queueRetry,
	},
	{
		name: 'queue:flush-failed',
		description: 'Delete failed jobs; requires --force',
		usage: '--force',
		flags: ['--force'],
		confirmDeletion: true,
		mode: 'application',
		handler: (runtime) => runtime.queueFlushFailed,
	},
	{
		name: 'queue:quarantined',
		description: 'List quarantined queue messages',
		usage: '[limit]',
		maxPositionals: 1,
		mode: 'application',
		handler: (runtime) => runtime.queueQuarantined,
	},
	{
		name: 'queue:forget-quarantined',
		description: 'Delete one quarantined message by id',
		usage: '<id>',
		maxPositionals: 1,
		mode: 'application',
		handler: (runtime) => runtime.queueForgetQuarantined,
	},
	{
		name: 'queue:flush-quarantined',
		description: 'Delete quarantined messages; requires --force',
		usage: '--force',
		flags: ['--force'],
		confirmDeletion: true,
		mode: 'application',
		handler: (runtime) => runtime.queueFlushQuarantined,
	},
	{
		name: 'queue:recover-quarantined',
		description:
			'Record messages quarantined during a storage outage as failed jobs; requires --force',
		usage: '--force',
		flags: ['--force'],
		confirmDeletion: true,
		mode: 'application',
		handler: (runtime) => runtime.queueRecoverQuarantined,
	},
	{
		name: 'openapi:generate',
		description: 'Generate the OpenAPI contract',
		mode: 'application',
		handler: (runtime) => runtime.openapiGenerate,
	},
	{
		name: 'openapi:check',
		description: 'Check the generated OpenAPI contract against the checked-in contract',
		mode: 'application',
		handler: (runtime) => runtime.openapiCheck,
	},
	{
		name: 'schedule:run',
		description: 'Run due scheduled tasks once',
		mode: 'application',
		entry: 'schedule',
		handler: (runtime, path) => runtime.scheduleRun(path),
	},
	{
		name: 'secrets:check',
		description:
			"Check this environment, with the application's defaults, against the production settings and secrets rules, without booting",
		mode: 'cli',
		handler: (app) => async () => async () => {
			await secretsCheckCommand(Object.freeze({ ...process.env }), app.application);
		},
	},
	{
		name: 'env:init',
		description:
			'Create .env from .env.example with fresh local secrets, or add the keys .env lacks; never changes existing keys',
		mode: 'cli',
		handler:
			(app) =>
			async () =>
			async (...args) => {
				envInitCommand(app.root, args);
			},
	},
	{
		name: 'auth:provision-admin',
		description: 'Provision an initial administrator through explicit application policy',
		usage: '--email <address> --name <name> --password-stdin [--tenant <id>]',
		flags: ['--password-stdin'],
		values: ['--email', '--name', '--tenant'],
		mode: 'generated',
	},
	{
		name: 'encryption:rotate',
		description:
			'Re-encrypt stored account fields under the active KMS key, resuming from the last checkpoint',
		mode: 'generated',
	},
];

const byName = new Map(COMMAND_DEFINITIONS.map((definition) => [definition.name, definition]));

function commandDefinition(name: string): CommandDefinition | undefined {
	return byName.get(name);
}

/** The contract for `name`: the caller's contract replaces the definition of the same name. */
function commandContract(name: string, contracts?: CommandContracts): CommandContract | undefined {
	return contracts && Object.hasOwn(contracts, name) ? contracts[name] : byName.get(name);
}

/** The configured path of a command's entry; undefined when strata.config.ts leaves it out. */
function entryPath(entry: CommandEntry | undefined, app: StrataAppConfig): string | undefined {
	return entry ? app[entry] || undefined : '';
}

/** The CLI's own commands that `app` enables. */
function cliCommands(app: StrataAppConfig): StrataCommandMap {
	const commands: StrataCommandMap = {};

	for (const definition of COMMAND_DEFINITIONS) {
		if (definition.mode === 'cli') {
			const path = entryPath(definition.entry, app);

			if (path !== undefined) {
				commands[definition.name] = definition.handler(app, path);
			}
		}
	}

	return commands;
}

/** The commands that boot the application, with handlers from its runtime. */
function applicationHandlers(app: StrataAppConfig, runtime: ApplicationRuntime): StrataCommandMap {
	const commands: StrataCommandMap = {};

	for (const definition of COMMAND_DEFINITIONS) {
		if (definition.mode === 'application') {
			const path = entryPath(definition.entry, app);

			if (path !== undefined) {
				commands[definition.name] = definition.handler(runtime, path);
			}
		}
	}

	return commands;
}

export type { CommandDefinition, ScaffoldDefinition };
export {
	applicationHandlers,
	cliCommands,
	COMMAND_DEFINITIONS,
	commandContract,
	commandDefinition,
};
