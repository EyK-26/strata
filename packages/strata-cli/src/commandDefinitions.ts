import type { ApplicationRuntime } from './applicationCommands.ts';
import {
	createWorkspaceCommand,
	encryptionRotateCommand,
	provisionAdminCommand,
	resetMfaCommand,
} from './commands/accounts.ts';
import { devCommand } from './commands/dev.ts';
import {
	migrateCommand,
	migrateFreshCommand,
	migrateRollbackCommand,
	migrateStatusCommand,
} from './commands/migrate.ts';
import { runCommand } from './commands/run.ts';
import { secretsCheckCommand } from './commands/secretsCheck.ts';
import { startCommand } from './commands/start.ts';
import type { Tool } from './commands/tools.ts';
import { envInitCommand } from './environmentFile.ts';
import { SCAFFOLD_DEFINITIONS } from './scaffold/definitions.ts';
import { templateMaker } from './scaffold/makeApplication.ts';
import type {
	ApplicationCommandMap,
	CommandContract,
	CommandContracts,
	StrataAppConfig,
	StrataCommandLoader,
	StrataCommandMap,
} from './types.ts';

/** A strata.config.ts entry whose presence registers a command; the handler receives its path. */
type CommandEntry = 'application' | 'schedule';

/**
 * One command of the published CLI: its name, help text and argument contract, how it runs and
 * where its handler comes from. Dispatch, argument parsing and help all read these records.
 */
type CommandDefinition = CommandContract & {
	readonly name: string;
	readonly capability?: 'redisQueue' | 'views';
} & (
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
	);

/** Writes application files from a template; registered in every application. */
type ScaffoldDefinition = CommandContract & {
	readonly name: string;
	readonly mode: 'scaffold';
	readonly capability?: 'views';
	readonly handler: StrataCommandLoader;
};

const ROLLBACK_USAGE =
	'[--force] [--test] [--step <count>]\nOutside local, development and test environments, --force confirms the rollback.';

function tool(
	name: Tool,
	description: string,
	contract: Omit<CommandContract, 'description'> = {},
): CommandDefinition {
	return {
		name,
		description,
		...contract,
		mode: 'cli',
		entry: 'application',
		handler: (app) => async () => {
			const { runTool } = await import('./commands/tools.ts');

			return (...args) => runTool(name, app, args, process.env);
		},
	};
}

const COMMAND_DEFINITIONS: readonly CommandDefinition[] = [
	{ name: 'help', description: 'List available commands', mode: 'help' },
	tool('about', 'Show application, Strata and Bun details'),
	tool('config:show', 'Show non-sensitive settings and resolved drivers'),
	tool('doctor', 'Check application configuration, registrations and dependencies', {
		usage: '[--json]',
		flags: ['--json'],
	}),
	tool('event:list', 'List registered listeners and durable events'),
	tool('policy:list', 'List registered policy resources'),
	tool('model:show', 'Show a model’s table, fields, relations, tenancy and timestamps', {
		usage: '<Model> [--json]',
		flags: ['--json'],
		maxPositionals: 1,
	}),
	tool('model:check', 'Compare registered models with their database tables', {
		usage: '[Model] [--json]',
		flags: ['--json'],
		maxPositionals: 1,
	}),
	tool('model:sync', 'Rewrite a model’s fields block to match its table', {
		usage: '[Model] [--dry-run]',
		flags: ['--dry-run'],
		maxPositionals: 1,
	}),
	tool('route:list', 'List registered HTTP routes', {
		usage: '[--path <fragment>] [--json]',
		values: ['--path'],
		inline: ['--path'],
		flags: ['--json'],
	}),
	tool('db:show', 'List public tables readable by the runtime role', {
		usage: '[--json]',
		flags: ['--json'],
	}),
	tool('db:table', 'Inspect a public table’s columns, indexes and constraints', {
		usage: '<table> [--json]',
		flags: ['--json'],
		maxPositionals: 1,
	}),
	tool('queue:monitor', 'Inspect shared queue depth and failures', {
		usage: '[--max <unfinished>]',
		values: ['--max'],
		inline: ['--max'],
	}),
	tool('down', 'Enable maintenance mode on this application host', {
		usage: '[--retry <seconds>]',
		values: ['--retry'],
		inline: ['--retry'],
	}),
	tool('up', 'Disable maintenance mode on this application host'),
	tool('db:seed', 'Run the development seed or a named seeder', {
		usage: '[Group/Name] [--tenant <id>]',
		values: ['--tenant'],
		inline: ['--tenant'],
		maxPositionals: 1,
	}),
	tool(
		'test',
		'Run Bun tests. --database checks isolated settings without rewriting the child environment',
		{
			usage: '[filter] [--database] [--coverage]',
			flags: ['--coverage', '--database'],
			maxPositionals: 1,
		},
	),
	tool('tinker', 'Run code in the booted application: a prompt, piped input or --execute', {
		usage: '[--execute <code>]',
		values: ['--execute'],
		inline: ['--execute'],
	}),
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
		usage: '[--seed] [--test] [--pretend]',
		flags: ['--seed', '--test', '--pretend'],
		mode: 'cli',
		entry: 'application',
		handler:
			(app) =>
			async () =>
			async (...args) => {
				await migrateCommand(app, args);
			},
	},
	{
		name: 'migrate:status',
		description: 'List applied, pending, changed and missing migrations',
		usage: '[--json] [--check] [--test]',
		flags: ['--json', '--check', '--test'],
		mode: 'cli',
		entry: 'application',
		handler:
			(app) =>
			async () =>
			async (...args) => {
				await migrateStatusCommand(app, args);
			},
	},
	{
		name: 'migrate:rollback',
		description:
			'Roll back the most recent migration batch; requires --force outside local and test',
		usage: ROLLBACK_USAGE,
		flags: ['--force', '--test'],
		values: ['--step'],
		confirmOutsideLocal: true,
		mode: 'cli',
		entry: 'application',
		handler:
			(app) =>
			async () =>
			async (...args) => {
				await migrateRollbackCommand(app, args);
			},
	},
	{
		name: 'migrate:fresh',
		description:
			'Development/test only: reset and migrate the database; --seed also seeds; --test targets the TEST_* databases',
		usage: '[--seed] [--test]',
		flags: ['--seed', '--test'],
		optionHint: 'migrate:fresh supports only --seed and --test.',
		mode: 'cli',
		entry: 'application',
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
		capability: 'redisQueue',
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
		description: 'List failed jobs or show one exception message in APP_ENV=local',
		usage: '[<id> --show-reason]',
		flags: ['--show-reason'],
		maxPositionals: 1,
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
		capability: 'redisQueue',
		description: 'List quarantined queue messages',
		usage: '[limit]',
		maxPositionals: 1,
		mode: 'application',
		handler: (runtime) => runtime.queueQuarantined,
	},
	{
		name: 'queue:forget-quarantined',
		capability: 'redisQueue',
		description: 'Delete one quarantined message by id',
		usage: '<id>',
		maxPositionals: 1,
		mode: 'application',
		handler: (runtime) => runtime.queueForgetQuarantined,
	},
	{
		name: 'queue:flush-quarantined',
		capability: 'redisQueue',
		description: 'Delete quarantined messages; requires --force',
		usage: '--force',
		flags: ['--force'],
		confirmDeletion: true,
		mode: 'application',
		handler: (runtime) => runtime.queueFlushQuarantined,
	},
	{
		name: 'queue:recover-quarantined',
		capability: 'redisQueue',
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
		description: 'Generate the OpenAPI contract and optionally its TypeScript SDK',
		usage: '[--sdk]',
		flags: ['--sdk'],
		mode: 'application',
		handler: (runtime) => runtime.openapiGenerate,
	},
	{
		name: 'openapi:check',
		description: 'Check the OpenAPI contract and optionally its TypeScript SDK',
		usage: '[--sdk]',
		flags: ['--sdk'],
		mode: 'application',
		handler: (runtime) => runtime.openapiCheck,
	},
	{
		name: 'schedule:list',
		description: 'List registered tasks and next scheduled runs',
		mode: 'application',
		entry: 'schedule',
		handler: (runtime, path) => runtime.scheduleRun(path, true),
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
		name: 'workspace:create',
		description: 'Create a workspace explicitly through the operations role',
		usage: '<slug>',
		maxPositionals: 1,
		mode: 'cli',
		entry: 'application',
		handler:
			(app) =>
			async () =>
			async (...args) => {
				await createWorkspaceCommand(app, args);
			},
	},
	{
		name: 'auth:provision-admin',
		description: 'Provision an initial administrator through explicit application policy',
		usage: '--email <address> --name <name> --password-stdin [--tenant <id>] [--local-mfa]',
		flags: ['--password-stdin', '--local-mfa'],
		values: ['--email', '--name', '--tenant'],
		mode: 'cli',
		entry: 'application',
		handler:
			(app) =>
			async () =>
			async (...args) => {
				await provisionAdminCommand(app, args);
			},
	},
	{
		name: 'auth:reset-mfa',
		description: 'Reset a recovered account’s MFA and revoke its credentials',
		usage: '<account-email>',
		maxPositionals: 1,
		mode: 'cli',
		entry: 'application',
		handler:
			(app) =>
			async () =>
			async (...args) => {
				await resetMfaCommand(app, args);
			},
	},
	{
		name: 'encryption:rotate',
		description:
			'Re-encrypt stored account fields under the active KMS key. Reruns skip current rows',
		mode: 'cli',
		entry: 'application',
		handler:
			(app) =>
			async () =>
			async (...args) => {
				await encryptionRotateCommand(app, args);
			},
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
		if (
			definition.mode === 'application' &&
			(!definition.capability || app.capabilities?.[definition.capability] !== false)
		) {
			const path = entryPath(definition.entry, app);

			if (path !== undefined) {
				commands[definition.name] = definition.handler(runtime, path);
			}
		}
	}

	return commands;
}

function scaffoldHandlers(
	app: StrataAppConfig,
	registered: ApplicationCommandMap = {},
): StrataCommandMap {
	return Object.fromEntries(
		SCAFFOLD_DEFINITIONS.filter(
			({ capability }) => !capability || app.capabilities?.[capability] !== false,
		).map(({ name, handler }) => [
			name,
			name === 'make:command' ? templateMaker(name, registered) : handler,
		]),
	);
}

export type { CommandDefinition, ScaffoldDefinition };
export {
	applicationHandlers,
	cliCommands,
	COMMAND_DEFINITIONS,
	commandContract,
	commandDefinition,
	scaffoldHandlers,
};
