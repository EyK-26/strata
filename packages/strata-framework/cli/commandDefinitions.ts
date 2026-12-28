import type { ApplicationRuntime } from './applicationCommands.ts';
import {
	createWorkspaceCommand,
	encryptionRotateCommand,
	provisionAdminCommand,
	resetMfaCommand,
} from './commands/accounts.ts';
import { devCommand } from './commands/dev.ts';
import { installCommand } from './commands/install.ts';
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
	StrataAppConfig,
	StrataCommandLoader,
	StrataCommandMap,
} from './types.ts';

/** An application file whose presence registers a command; the handler receives its path. */
type CommandEntry = 'application' | 'server';

/**
 * One command of the published CLI: its name, help text and argument contract, how it runs and
 * where its handler comes from. Dispatch, argument parsing and help all read these records.
 */
type CommandDefinition = CommandContract & {
	readonly name: string;
	readonly capability?: 'redisQueue' | 'views';
} & (
		| {
				/** Describes this invocation's commands; applications cannot replace it. */
				readonly mode: 'help';
		  }
		| {
				/** The CLI's own command. */
				readonly mode: 'cli';
				readonly entry?: CommandEntry;
				readonly handler: (app: StrataAppConfig, entry: string) => StrataCommandLoader;
		  }
		| ScaffoldDefinition
		| {
				/** Boots the application of src/app.ts. */
				readonly mode: 'application';
				readonly handler: (runtime: ApplicationRuntime) => StrataCommandLoader;
		  }
	);

/** Writes application files from a template; registered in every application. */
type ScaffoldDefinition = CommandContract & {
	readonly name: string;
	readonly mode: 'scaffold';
	readonly capability?: 'views';
	readonly handler: StrataCommandLoader;
};

const TEST_DATABASES = {
	type: 'boolean',
	description: 'Use the databases of the TEST_* settings.',
} as const;

const JSON_OUTPUT = { type: 'boolean', description: 'Print JSON for tools.' } as const;

const FORCE = { type: 'boolean', description: 'Confirm the deletion.', required: true } as const;

const WORKER_NOTES =
	'Background workers are explicit: dev and start do not start them. Run this command in its own terminal with the same application configuration as HTTP. Idle polling is normal; startup output is not a dependency health check.';

function tool(name: Tool, contract: CommandContract): CommandDefinition {
	return {
		name,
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
	{
		name: 'list',
		description: 'List the commands, grouped by namespace',
		arguments: [
			{ name: 'namespace', description: 'Show one namespace, such as make', optional: true },
		],
		options: { json: JSON_OUTPUT },
		examples: ['bun strata list', 'bun strata list make', 'bun strata list --json'],
		mode: 'help',
	},
	{
		name: 'help',
		description: 'Show how to use one command',
		arguments: [{ name: 'command', description: 'The command to describe', optional: true }],
		examples: ['bun strata help make:model'],
		mode: 'help',
	},
	tool('about', {
		description: 'Show application, Strata and Bun details',
		examples: ['bun strata about'],
		guide: 'commands.md',
	}),
	tool('config:show', {
		description: 'Show non-sensitive settings and resolved drivers',
		examples: ['bun strata config:show'],
		guide: 'application.md',
	}),
	tool('doctor', {
		description: 'Check configuration, registrations and dependencies',
		options: { json: JSON_OUTPUT },
		examples: ['bun strata doctor', 'bun strata doctor --json'],
		guide: 'deployment.md',
	}),
	tool('event:list', {
		description: 'List registered listeners and durable events',
		examples: ['bun strata event:list'],
		guide: 'events.md',
	}),
	tool('policy:list', {
		description: 'List registered policy resources',
		examples: ['bun strata policy:list'],
		guide: 'authorization.md',
	}),
	tool('model:show', {
		description: 'Show a model’s table, fields, relations and tenancy',
		arguments: [{ name: 'Model', description: 'A registered model' }],
		options: { json: JSON_OUTPUT },
		examples: ['bun strata model:show Product'],
		guide: 'models.md',
	}),
	tool('model:check', {
		description: 'Compare registered models with their database tables',
		arguments: [{ name: 'Model', description: 'Check this model only', optional: true }],
		options: { json: JSON_OUTPUT },
		examples: ['bun strata model:check', 'bun strata model:check Product'],
		guide: 'models.md',
	}),
	tool('model:sync', {
		description: 'Rewrite a model’s fields block to match its table',
		arguments: [{ name: 'Model', description: 'Rewrite this model only', optional: true }],
		options: {
			'dry-run': { type: 'boolean', description: 'Print the change without writing it.' },
		},
		examples: ['bun strata model:sync Product --dry-run'],
		guide: 'models.md',
	}),
	tool('route:list', {
		description: 'List registered HTTP routes',
		options: {
			path: {
				type: 'string',
				value: '<fragment>',
				description: 'Show routes whose path contains the fragment.',
			},
			name: {
				type: 'string',
				value: '<fragment>',
				description: 'Show routes whose name contains the fragment.',
			},
			json: JSON_OUTPUT,
		},
		examples: ['bun strata route:list', 'bun strata route:list --path /api --json'],
		guide: 'routing.md',
	}),
	tool('route:show', {
		description: 'Show one route: its access rules, input, output and source',
		arguments: [{ name: 'name', description: 'A route name, as route:list shows it' }],
		examples: ['bun strata route:show api.projects.show'],
		guide: 'routing.md',
	}),
	tool('db:show', {
		description: 'List public tables readable by the runtime role',
		options: { json: JSON_OUTPUT },
		examples: ['bun strata db:show'],
		guide: 'migrations.md',
	}),
	tool('db:table', {
		description: 'Inspect a table’s columns, indexes and constraints',
		arguments: [{ name: 'table', description: 'A table in the public schema' }],
		options: { json: JSON_OUTPUT },
		examples: ['bun strata db:table users'],
		guide: 'migrations.md',
	}),
	tool('queue:monitor', {
		description: 'Inspect shared queue depth and failures',
		options: {
			max: {
				type: 'string',
				value: '<unfinished>',
				description: 'Fail when more jobs than this are unfinished.',
			},
		},
		examples: ['bun strata queue:monitor --max 100'],
		guide: 'jobs.md',
	}),
	tool('down', {
		description: 'Enable maintenance mode on this application host',
		options: {
			retry: {
				type: 'string',
				value: '<seconds>',
				default: '60',
				description: 'The Retry-After value sent to clients.',
			},
		},
		examples: ['bun strata down --retry 120'],
		guide: 'deployment.md',
	}),
	tool('up', {
		description: 'Disable maintenance mode on this application host',
		examples: ['bun strata up'],
		guide: 'deployment.md',
	}),
	tool('db:seed', {
		description: 'Run the development seed or a named seeder',
		arguments: [{ name: 'Group/Name', description: 'A seeder in src/db/seeders', optional: true }],
		options: {
			tenant: {
				type: 'string',
				value: '<id>',
				description: 'The workspace a named seeder writes to, in RLS applications.',
			},
		},
		examples: ['bun strata db:seed', 'bun strata db:seed ProductSeeder --tenant 1'],
		guide: 'migrations.md',
	}),
	tool('test', {
		description: 'Run Bun tests',
		arguments: [
			{
				name: 'filter',
				description: 'Run the test files whose path contains one of these',
				optional: true,
				variadic: true,
			},
		],
		options: {
			watch: { type: 'boolean', description: 'Rerun when a file the tests import changes.' },
			bail: {
				type: 'boolean',
				optionalValue: true,
				value: '<n>',
				description: 'Stop after n failures; one without a number.',
			},
			'test-name-pattern': {
				type: 'string',
				short: 't',
				value: '<pattern>',
				description: 'Run only the tests whose name matches the regular expression.',
			},
			timeout: {
				type: 'string',
				value: '<ms>',
				default: '5000',
				description: 'The time limit of one test.',
			},
			'update-snapshots': { type: 'boolean', short: 'u', description: 'Rewrite snapshot files.' },
			coverage: { type: 'boolean', description: 'Report test coverage.' },
			failed: {
				type: 'boolean',
				description: 'Run only the test files that failed in the previous run.',
			},
			database: {
				type: 'boolean',
				description: 'Check the isolated TEST_* database settings before running.',
			},
		},
		forwardsRest: true,
		examples: [
			'bun strata test Product Order',
			'bun strata test -t "creates a product" --bail',
			'bun strata test --failed',
		],
		notes: 'Arguments after -- go to bun test unchanged.',
		guide: 'testing.md',
	}),
	tool('tinker', {
		description: 'Run code in the booted application',
		options: {
			execute: {
				type: 'string',
				value: '<code>',
				description: 'Run the code and print its value instead of opening a prompt.',
			},
		},
		examples: ['bun strata tinker', 'bun strata tinker --execute "await Product.query().count()"'],
		guide: 'commands.md',
	}),
	{
		name: 'dev',
		description: 'Run the development server, restarting on changes',
		options: {
			migrate: { type: 'boolean', description: 'Apply pending migrations once before starting.' },
			'no-typecheck': { type: 'boolean', description: 'Do not run the TypeScript compiler.' },
		},
		examples: ['bun strata dev', 'bun strata dev --migrate', 'bun strata dev --no-typecheck'],
		notes:
			'Adding, editing or removing application files restarts the server. Workers run separately. With typescript and a tsconfig.json, type errors are printed as you edit; they never stop the server.',
		guide: 'commands.md',
		mode: 'cli',
		entry: 'server',
		handler:
			(app, server) =>
			async () =>
			async (...args) => {
				await devCommand(app, server, args);
			},
	},
	{
		name: 'start',
		description: 'Run the HTTP server',
		options: {
			migrate: { type: 'boolean', description: 'Apply pending migrations before starting.' },
		},
		examples: ['bun strata start', 'bun strata start --migrate'],
		notes: 'Workers run separately.',
		guide: 'deployment.md',
		mode: 'cli',
		entry: 'server',
		handler:
			(app, server) =>
			async () =>
			async (...args) => {
				await startCommand(app, server, args);
			},
	},
	{
		name: 'run',
		description: 'Run a TypeScript file in the application',
		arguments: [{ name: 'file', description: 'The script; it receives every argument after it' }],
		passThrough: true,
		examples: ['bun strata run scripts/backfill.ts --limit 10'],
		guide: 'commands.md',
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
		description: 'Apply pending migrations',
		options: {
			seed: { type: 'boolean', description: 'Run the seed entry afterwards.' },
			test: TEST_DATABASES,
			pretend: {
				type: 'boolean',
				description: 'List the pending migrations without applying them.',
			},
		},
		examples: ['bun strata migrate', 'bun strata migrate --seed', 'bun strata migrate --test'],
		guide: 'migrations.md',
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
		description: 'List applied, pending and missing migrations',
		options: {
			json: JSON_OUTPUT,
			check: { type: 'boolean', description: 'Exit 1 unless every migration is applied.' },
			test: TEST_DATABASES,
		},
		examples: ['bun strata migrate:status', 'bun strata migrate:status --check'],
		guide: 'migrations.md',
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
		description: 'Roll back the most recent migration batch',
		options: {
			force: {
				type: 'boolean',
				description: 'Confirm outside local, development and test environments.',
			},
			test: TEST_DATABASES,
			step: {
				type: 'string',
				value: '<count>',
				description: 'Roll back this many migrations instead of the last batch.',
			},
		},
		examples: ['bun strata migrate:rollback', 'bun strata migrate:rollback --step 1'],
		guide: 'migrations.md',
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
		description: 'Reset and migrate the database (development and test only)',
		options: {
			seed: { type: 'boolean', description: 'Run the seed entry afterwards.' },
			test: TEST_DATABASES,
		},
		examples: ['bun strata migrate:fresh --seed'],
		guide: 'migrations.md',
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
		examples: ['bun strata queue:work'],
		notes: WORKER_NOTES,
		guide: 'jobs.md',
		mode: 'application',
		handler: (runtime) => runtime.queueWork,
	},
	{
		name: 'outbox:failed',
		description: 'List failed deliveries, and those whose listener is not registered',
		arguments: [
			{ name: 'limit', description: 'How many failed deliveries to list', optional: true },
		],
		examples: ['bun strata outbox:failed', 'bun strata outbox:failed 20'],
		guide: 'events.md',
		mode: 'application',
		handler: (runtime) => runtime.outboxFailed,
	},
	{
		name: 'outbox:retry',
		description: 'Requeue one failed delivery',
		arguments: [
			{ name: 'event-id', description: 'The event of the delivery' },
			{ name: 'listener', description: 'The listener that failed' },
		],
		literalPositionals: true,
		examples: [
			'bun strata outbox:retry 41 invoice.send',
			'bun strata outbox:retry -- -41 -listener',
		],
		notes: 'Arguments after -- are taken literally, even when they start with a dash.',
		guide: 'events.md',
		mode: 'application',
		handler: (runtime) => runtime.outboxRetry,
	},
	{
		name: 'outbox:forget',
		description: 'Delete deliveries that are not to run',
		arguments: [
			{ name: 'event-id', description: 'The event of the delivery', optional: true },
			{ name: 'listener', description: 'The listener it was for', optional: true },
		],
		options: {
			listener: {
				type: 'string',
				value: '<name>',
				description: 'Delete the deliveries of every event for this listener.',
			},
		},
		examples: [
			'bun strata outbox:forget 41 invoice.send',
			'bun strata outbox:forget --listener invoice.send',
		],
		notes:
			'It keeps a delivery that a worker is running, and one of a registered listener unless it has failed. An event without a delivery is deleted too.',
		guide: 'events.md',
		mode: 'application',
		handler: (runtime) => runtime.outboxForget,
	},
	{
		name: 'outbox:prune',
		description: 'Delete a batch of completed events past retention',
		arguments: [
			{ name: 'retention-days', description: 'Keep events younger than this', optional: true },
			{ name: 'limit', description: 'The largest batch to delete', optional: true },
		],
		examples: ['bun strata outbox:prune 30 1000'],
		guide: 'events.md',
		mode: 'application',
		handler: (runtime) => runtime.outboxPrune,
	},
	{
		name: 'outbox:work',
		description: 'Poll SQL for durable listener deliveries',
		examples: ['bun strata outbox:work'],
		notes: `${WORKER_NOTES} It needs applied migrations and registered listeners.`,
		guide: 'events.md',
		mode: 'application',
		handler: (runtime) => runtime.outboxWork,
	},
	{
		name: 'queue:failed',
		description: 'List failed jobs, or show one failure’s message',
		arguments: [{ name: 'id', description: 'A failed job', optional: true }],
		options: {
			'show-reason': {
				type: 'boolean',
				description:
					'Print the first line of the job’s exception, with known credential forms masked.',
			},
		},
		examples: ['bun strata queue:failed', 'bun strata queue:failed 12 --show-reason'],
		guide: 'jobs.md',
		mode: 'application',
		handler: (runtime) => runtime.queueFailed,
	},
	{
		name: 'queue:retry',
		description: 'Retry a failed job by id',
		arguments: [{ name: 'id', description: 'A failed job' }],
		examples: ['bun strata queue:retry 12'],
		guide: 'jobs.md',
		mode: 'application',
		handler: (runtime) => runtime.queueRetry,
	},
	{
		name: 'queue:flush-failed',
		description: 'Delete failed jobs',
		options: { force: FORCE },
		examples: ['bun strata queue:flush-failed --force'],
		guide: 'jobs.md',
		confirmDeletion: true,
		mode: 'application',
		handler: (runtime) => runtime.queueFlushFailed,
	},
	{
		name: 'queue:quarantined',
		capability: 'redisQueue',
		description: 'List quarantined queue messages',
		arguments: [
			{ name: 'limit', description: 'How many to list from each priority', optional: true },
		],
		examples: ['bun strata queue:quarantined 20'],
		guide: 'jobs.md',
		mode: 'application',
		handler: (runtime) => runtime.queueQuarantined,
	},
	{
		name: 'queue:forget-quarantined',
		capability: 'redisQueue',
		description: 'Delete one quarantined message by id',
		arguments: [{ name: 'id', description: 'A quarantined message' }],
		examples: ['bun strata queue:forget-quarantined 0b1c2d3e'],
		guide: 'jobs.md',
		mode: 'application',
		handler: (runtime) => runtime.queueForgetQuarantined,
	},
	{
		name: 'queue:flush-quarantined',
		capability: 'redisQueue',
		description: 'Delete quarantined messages',
		options: { force: FORCE },
		examples: ['bun strata queue:flush-quarantined --force'],
		guide: 'jobs.md',
		confirmDeletion: true,
		mode: 'application',
		handler: (runtime) => runtime.queueFlushQuarantined,
	},
	{
		name: 'queue:recover-quarantined',
		capability: 'redisQueue',
		description: 'Record messages quarantined in a storage outage as failed jobs',
		options: { force: { ...FORCE, description: 'Confirm the recovery.' } },
		examples: ['bun strata queue:recover-quarantined --force'],
		guide: 'jobs.md',
		confirmDeletion: true,
		mode: 'application',
		handler: (runtime) => runtime.queueRecoverQuarantined,
	},
	{
		name: 'build',
		capability: 'views',
		description: 'Build the browser scripts of the pages that hydrate into dist/pages',
		examples: ['bun strata build'],
		notes: 'Run it in the production build step. It needs no environment or database.',
		guide: 'pages.md',
		mode: 'cli',
		handler: (app) => async () => {
			const { writePageBuild } = await import('#bootstrap/react/build');

			return async () => {
				const { files } = await writePageBuild(app.root);

				console.log(`Wrote ${files.size} files to dist/pages.`);
			};
		},
	},
	{
		name: 'openapi:generate',
		description: 'Generate the OpenAPI contract',
		options: { sdk: { type: 'boolean', description: 'Also write the TypeScript SDK.' } },
		examples: ['bun strata openapi:generate --sdk'],
		guide: 'commands.md',
		mode: 'application',
		handler: (runtime) => runtime.openapiGenerate,
	},
	{
		name: 'openapi:check',
		description: 'Check that the OpenAPI contract is current',
		options: { sdk: { type: 'boolean', description: 'Also check the TypeScript SDK.' } },
		examples: ['bun strata openapi:check --sdk'],
		guide: 'commands.md',
		mode: 'application',
		handler: (runtime) => runtime.openapiCheck,
	},
	{
		name: 'schedule:list',
		description: 'List registered tasks and next scheduled runs',
		examples: ['bun strata schedule:list'],
		guide: 'schedule.md',
		mode: 'application',
		handler: (runtime) => runtime.scheduleRun(true),
	},
	{
		name: 'schedule:run',
		description: 'Run due scheduled tasks once',
		examples: ['bun strata schedule:run'],
		guide: 'schedule.md',
		mode: 'application',
		handler: (runtime) => runtime.scheduleRun(),
	},
	{
		name: 'secrets:check',
		description: 'Check settings and secrets; production rules in production',
		examples: ['bun strata secrets:check'],
		notes:
			'Uses this environment with the application’s defaults and does not boot the application.',
		guide: 'deployment.md',
		mode: 'cli',
		entry: 'application',
		handler: (app) => async () => async () => {
			await secretsCheckCommand(Object.freeze({ ...process.env }), app);
		},
	},
	{
		name: 'env:init',
		description: 'Create .env with fresh local secrets, or add missing keys',
		examples: ['bun strata env:init'],
		notes: 'Reads .env.example. Keys .env already has are never changed.',
		guide: 'application.md',
		mode: 'cli',
		handler:
			(app) =>
			async () =>
			async (...args) => {
				envInitCommand(app.root, args);
			},
	},
	{
		name: 'install',
		description: 'Switch a capability on in this application',
		arguments: [
			{
				name: 'capability',
				description: 'Without it, list each and whether it is on',
				optional: true,
			},
		],
		examples: ['bun strata install', 'bun strata install billing'],
		guide: 'commands.md',
		mode: 'cli',
		handler:
			(app) =>
			async () =>
			async (...args) => {
				await installCommand(app.root, args);
			},
	},
	{
		name: 'workspace:create',
		description: 'Create a workspace through the operations role',
		arguments: [{ name: 'slug', description: 'The new workspace’s slug' }],
		options: {
			owner: {
				type: 'string',
				value: '<email>',
				description: 'The email of an existing account that becomes the owner.',
			},
		},
		examples: [
			'bun strata workspace:create acme',
			'bun strata workspace:create acme --owner you@acme.test',
		],
		guide: 'workspace-members.md',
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
		description: 'Provision an initial administrator',
		options: {
			email: {
				type: 'string',
				value: '<address>',
				required: true,
				description: 'The administrator’s email address.',
			},
			name: {
				type: 'string',
				value: '<name>',
				required: true,
				description: 'The administrator’s name.',
			},
			'password-stdin': {
				type: 'boolean',
				required: true,
				description: 'Read the password from standard input.',
			},
			tenant: {
				type: 'string',
				value: '<id>',
				description: 'The workspace, in tenant applications.',
			},
			'local-mfa': {
				type: 'boolean',
				description: 'Set up MFA here; refused in production and staging.',
			},
		},
		examples: [
			'bun strata auth:provision-admin --email ada@example.test --name Ada --password-stdin',
		],
		guide: 'auth.md',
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
		arguments: [{ name: 'account-email', description: 'The recovered account' }],
		examples: ['bun strata auth:reset-mfa ada@example.test'],
		guide: 'auth.md',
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
		description: 'Re-encrypt every encrypted column under the active KMS key',
		examples: ['bun strata encryption:rotate'],
		notes: 'Reruns skip rows that already use the active key.',
		guide: 'encryption.md',
		mode: 'cli',
		entry: 'application',
		handler: (app) => async () => async () => {
			await encryptionRotateCommand(app);
		},
	},
];

const byName = new Map(COMMAND_DEFINITIONS.map((definition) => [definition.name, definition]));

function commandDefinition(name: string): CommandDefinition | undefined {
	return byName.get(name);
}

/** The path of a command's entry; undefined outside an application. */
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
			commands[definition.name] = definition.handler(runtime);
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
	commandDefinition,
	scaffoldHandlers,
};
