import { runApplicationCommand } from './projectCommands.ts';
import { SCAFFOLD_DEFINITIONS } from './scaffold/definitions.ts';
import type { ApplicationCommandMap, CommandDefinition, StrataAppConfig } from './types.ts';

const TEST_DATABASES = {
	type: 'boolean',
	description: 'Use the databases of the TEST_* settings.',
} as const;

const JSON_OUTPUT = { type: 'boolean', description: 'Print JSON for tools.' } as const;

const FORCE = { type: 'boolean', description: 'Confirm the deletion.', required: true } as const;

const WORKER_NOTES =
	'Background workers are explicit: dev and start do not start them. Run this command in its own terminal with the same application configuration as HTTP. Idle polling is normal; startup output is not a dependency health check.';

const COMMAND_DEFINITIONS: readonly CommandDefinition[] = [
	{
		name: 'list',
		description: 'List the commands, grouped by namespace',
		arguments: [
			{ name: 'namespace', description: 'Show one namespace, such as make', optional: true },
		],
		options: { json: JSON_OUTPUT },
		examples: ['bun strata list', 'bun strata list make', 'bun strata list --json'],
	},
	{
		name: 'help',
		description: 'Show how to use one command',
		arguments: [{ name: 'command', description: 'The command to describe', optional: true }],
		examples: ['bun strata help make:model'],
	},
	{
		name: 'about',
		inApplication: true,
		load: async () => (await import('./commands/diagnostics.ts')).about,
		description: 'Show application, Strata and Bun details',
		examples: ['bun strata about'],
		guide: 'commands.md',
	},
	{
		name: 'config:show',
		inApplication: true,
		load: async () => (await import('./commands/diagnostics.ts')).configShow,
		description: 'Show non-sensitive settings and resolved drivers',
		examples: ['bun strata config:show'],
		guide: 'application.md',
	},
	{
		name: 'doctor',
		inApplication: true,
		load: async () => (await import('./commands/diagnostics.ts')).doctor,
		description: 'Check configuration, registrations and dependencies',
		options: { json: JSON_OUTPUT },
		examples: ['bun strata doctor', 'bun strata doctor --json'],
		guide: 'deployment.md',
	},
	{
		name: 'event:list',
		inApplication: true,
		load: async () => (await import('./commands/diagnostics.ts')).eventList,
		description: 'List registered listeners and durable events',
		options: { json: JSON_OUTPUT },
		examples: ['bun strata event:list'],
		guide: 'events.md',
	},
	{
		name: 'policy:list',
		inApplication: true,
		load: async () => (await import('./commands/diagnostics.ts')).policyList,
		description: 'List registered policy resources',
		options: { json: JSON_OUTPUT },
		examples: ['bun strata policy:list'],
		guide: 'authorization.md',
	},
	{
		name: 'model:show',
		inApplication: true,
		load: async () => (await import('./commands/models.ts')).show,
		description: 'Show a model’s table, fields, relations and workspace column',
		arguments: [{ name: 'Model', description: 'A registered model' }],
		options: { json: JSON_OUTPUT },
		examples: ['bun strata model:show Product'],
		guide: 'models.md',
	},
	{
		name: 'model:check',
		inApplication: true,
		load: async () => (await import('./commands/models.ts')).check,
		description: 'Compare registered models with their database tables',
		arguments: [{ name: 'Model', description: 'Check this model only', optional: true }],
		options: { json: JSON_OUTPUT },
		examples: ['bun strata model:check', 'bun strata model:check Product'],
		guide: 'models.md',
	},
	{
		name: 'model:sync',
		inApplication: true,
		load: async () => (await import('./commands/models.ts')).sync,
		description: 'Rewrite a model’s fields block to match its table',
		arguments: [{ name: 'Model', description: 'Rewrite this model only', optional: true }],
		options: {
			'dry-run': { type: 'boolean', description: 'Print the change without writing it.' },
		},
		examples: ['bun strata model:sync Product --dry-run'],
		guide: 'models.md',
	},
	{
		name: 'route:list',
		inApplication: true,
		load: async () => (await import('./commands/diagnostics.ts')).routeList,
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
	},
	{
		name: 'route:show',
		inApplication: true,
		load: async () => (await import('./commands/diagnostics.ts')).routeShow,
		description: 'Show one route: its access rules, input, output and source',
		arguments: [{ name: 'route', description: 'A route name or path, as route:list shows it' }],
		examples: [
			'bun strata route:show api.projects.show',
			'bun strata route:show /api/v1/auth/login',
		],
		guide: 'routing.md',
	},
	{
		name: 'db:show',
		inApplication: true,
		load: async () => (await import('./commands/diagnostics.ts')).dbShow,
		description: 'List public tables readable by the runtime role',
		options: { json: JSON_OUTPUT },
		examples: ['bun strata db:show'],
		guide: 'migrations.md',
	},
	{
		name: 'db:table',
		inApplication: true,
		load: async () => (await import('./commands/diagnostics.ts')).dbTable,
		description: 'Inspect a table’s columns, indexes and constraints',
		arguments: [{ name: 'table', description: 'A table in the public schema' }],
		options: { json: JSON_OUTPUT },
		examples: ['bun strata db:table users'],
		guide: 'migrations.md',
	},
	{
		name: 'queue:monitor',
		inApplication: true,
		load: async () => (await import('./commands/diagnostics.ts')).queueMonitor,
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
	},
	{
		name: 'down',
		inApplication: true,
		load: async () => (await import('./commands/maintenance.ts')).down,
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
	},
	{
		name: 'up',
		inApplication: true,
		load: async () => (await import('./commands/maintenance.ts')).up,
		description: 'Disable maintenance mode on this application host',
		examples: ['bun strata up'],
		guide: 'deployment.md',
	},
	{
		name: 'db:seed',
		inApplication: true,
		load: async () => (await import('./commands/seed.ts')).run,
		description: 'Run the development seed or a named seeder',
		arguments: [{ name: 'Group/Name', description: 'A seeder in src/db/seeders', optional: true }],
		options: {
			workspace: {
				type: 'string',
				value: '<id>',
				description: 'The workspace a named seeder writes to, in an application with workspaces.',
			},
		},
		examples: ['bun strata db:seed', 'bun strata db:seed ProductSeeder --workspace 1'],
		guide: 'migrations.md',
	},
	{
		name: 'test',
		inApplication: true,
		load: async () => (await import('./commands/test.ts')).run,
		description: 'Run Bun tests',
		options: {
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
		notes: 'Every other argument, and all after --, goes to bun test unchanged.',
		guide: 'testing.md',
	},
	{
		name: 'tinker',
		inApplication: true,
		load: async () => (await import('./commands/tinker.ts')).run,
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
	},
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
		inApplication: true,
		load: async () => (await import('./commands/dev.ts')).run,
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
		inApplication: true,
		load: async () => (await import('./commands/start.ts')).run,
	},
	{
		name: 'run',
		description: 'Run a TypeScript file in the application',
		arguments: [{ name: 'file', description: 'The script; it receives every argument after it' }],
		passThrough: true,
		examples: ['bun strata run scripts/backfill.ts --limit 10'],
		guide: 'commands.md',
		load: async () => (await import('./commands/run.ts')).run,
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
		inApplication: true,
		load: async () => (await import('./commands/migrate.ts')).migrate,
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
		inApplication: true,
		load: async () => (await import('./commands/migrate.ts')).status,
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
		inApplication: true,
		load: async () => (await import('./commands/migrate.ts')).rollback,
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
		inApplication: true,
		load: async () => (await import('./commands/migrate.ts')).fresh,
	},
	...SCAFFOLD_DEFINITIONS,
	{
		name: 'queue:work',
		capability: 'redisQueue',
		description: 'Poll Redis for queued jobs; requires REDIS_URL',
		examples: ['bun strata queue:work'],
		notes: WORKER_NOTES,
		guide: 'jobs.md',
		inApplication: true,
		load: async () => (await import('./queueWorker.ts')).run,
	},
	{
		name: 'outbox:failed',
		description: 'List failed deliveries, and those whose listener is not registered',
		arguments: [
			{ name: 'limit', description: 'How many failed deliveries to list', optional: true },
		],
		options: { json: JSON_OUTPUT },
		examples: ['bun strata outbox:failed', 'bun strata outbox:failed 20'],
		guide: 'events.md',
		inApplication: true,
		load: async () => (await import('./outboxFailed.ts')).failed,
	},
	{
		name: 'outbox:retry',
		description: 'Requeue one failed delivery',
		arguments: [
			{ name: 'event-id', description: 'The event of the delivery' },
			{ name: 'listener', description: 'The listener that failed' },
		],
		examples: [
			'bun strata outbox:retry 41 invoice.send',
			'bun strata outbox:retry -- -41 -listener',
		],
		notes: 'Arguments after -- are taken literally, even when they start with a dash.',
		guide: 'events.md',
		inApplication: true,
		load: async () => (await import('./outboxFailed.ts')).retry,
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
		inApplication: true,
		load: async () => (await import('./outboxFailed.ts')).forget,
	},
	{
		name: 'outbox:work',
		description: 'Poll SQL for durable listener deliveries',
		examples: ['bun strata outbox:work'],
		notes: `${WORKER_NOTES} It needs applied migrations and registered listeners.`,
		guide: 'events.md',
		inApplication: true,
		load: async () => (await import('./outboxWorker.ts')).run,
	},
	{
		name: 'prune',
		description: 'Delete expired credentials and records past retention',
		examples: ['bun strata prune'],
		guide: 'schedule.md',
		inApplication: true,
		load: async () => (await import('./commands/prune.ts')).run,
	},
	{
		name: 'queue:failed',
		description: 'List failed jobs, or show one failure’s message',
		arguments: [{ name: 'id', description: 'A failed job', optional: true }],
		options: { json: JSON_OUTPUT },
		examples: ['bun strata queue:failed', 'bun strata queue:failed 12'],
		notes:
			'With an id it prints the first line of the failure message, with known credential forms masked. That line can hold personal data.',
		guide: 'jobs.md',
		inApplication: true,
		load: async () => (await import('./queueFailed.ts')).failed,
	},
	{
		name: 'queue:retry',
		description: 'Retry a failed job by id, or all of them',
		arguments: [{ name: 'id|all', description: 'A failed job, or every one' }],
		examples: ['bun strata queue:retry 12', 'bun strata queue:retry all'],
		guide: 'jobs.md',
		inApplication: true,
		load: async () => (await import('./queueFailed.ts')).retry,
	},
	{
		name: 'queue:flush-failed',
		description: 'Delete failed jobs',
		options: { force: FORCE },
		examples: ['bun strata queue:flush-failed --force'],
		guide: 'jobs.md',
		inApplication: true,
		load: async () => (await import('./queueFailed.ts')).flush,
	},
	{
		name: 'queue:quarantined',
		capability: 'redisQueue',
		description: 'List quarantined queue messages',
		arguments: [
			{ name: 'limit', description: 'How many to list from each priority', optional: true },
		],
		options: { json: JSON_OUTPUT },
		examples: ['bun strata queue:quarantined 20'],
		notes: 'The preview is the start of each message. It can hold personal data.',
		guide: 'jobs.md',
		inApplication: true,
		load: async () => (await import('./queueQuarantine.ts')).list,
	},
	{
		name: 'queue:forget-quarantined',
		capability: 'redisQueue',
		description: 'Delete one quarantined message by id',
		arguments: [{ name: 'id', description: 'A quarantined message' }],
		examples: ['bun strata queue:forget-quarantined 0b1c2d3e'],
		guide: 'jobs.md',
		inApplication: true,
		load: async () => (await import('./queueQuarantine.ts')).forget,
	},
	{
		name: 'queue:flush-quarantined',
		capability: 'redisQueue',
		description: 'Delete quarantined messages',
		options: { force: FORCE },
		examples: ['bun strata queue:flush-quarantined --force'],
		guide: 'jobs.md',
		inApplication: true,
		load: async () => (await import('./queueQuarantine.ts')).flush,
	},
	{
		name: 'queue:recover-quarantined',
		capability: 'redisQueue',
		description: 'Record messages quarantined in a storage outage as failed jobs',
		options: { force: { ...FORCE, description: 'Confirm the recovery.' } },
		examples: ['bun strata queue:recover-quarantined --force'],
		guide: 'jobs.md',
		inApplication: true,
		load: async () => (await import('./queueQuarantine.ts')).recover,
	},
	{
		name: 'build',
		description: 'Build the browser scripts of the pages that hydrate into dist/pages',
		examples: ['bun strata build'],
		notes: 'Run it in the production build step. It needs no environment or database.',
		guide: 'pages.md',
		load: async () => (await import('./commands/build.ts')).run,
	},
	{
		name: 'openapi:generate',
		description: 'Generate the OpenAPI contract',
		options: { sdk: { type: 'boolean', description: 'Also write the TypeScript SDK.' } },
		examples: ['bun strata openapi:generate --sdk'],
		guide: 'commands.md',
		inApplication: true,
		load: async () => (await import('./openapi.ts')).generate,
	},
	{
		name: 'openapi:check',
		description: 'Check that the OpenAPI contract is current',
		options: { sdk: { type: 'boolean', description: 'Also check the TypeScript SDK.' } },
		examples: ['bun strata openapi:check --sdk'],
		guide: 'commands.md',
		inApplication: true,
		load: async () => (await import('./openapi.ts')).check,
	},
	{
		name: 'schedule:list',
		description: 'List registered tasks and next scheduled runs',
		options: { json: JSON_OUTPUT },
		examples: ['bun strata schedule:list'],
		guide: 'schedule.md',
		inApplication: true,
		load: async () => (await import('./schedule.ts')).list,
	},
	{
		name: 'schedule:run',
		description: 'Run due scheduled tasks once',
		examples: ['bun strata schedule:run'],
		guide: 'schedule.md',
		inApplication: true,
		load: async () => (await import('./schedule.ts')).run,
	},
	{
		name: 'secrets:check',
		description: 'Check settings and secrets; production rules in production',
		examples: ['bun strata secrets:check'],
		notes:
			'Uses this environment with the application’s defaults and does not boot the application.',
		guide: 'deployment.md',
		inApplication: true,
		load: async () => (await import('./commands/secretsCheck.ts')).run,
	},
	{
		name: 'env:init',
		description: 'Create .env with fresh local secrets, or add missing keys',
		examples: ['bun strata env:init'],
		notes: 'Reads .env.example. Keys .env already has are never changed.',
		guide: 'application.md',
		load: async () => (await import('./environmentFile.ts')).run,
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
		options: { json: JSON_OUTPUT },
		examples: ['bun strata install', 'bun strata install billing'],
		guide: 'commands.md',
		load: async () => (await import('./commands/install.ts')).run,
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
		inApplication: true,
		load: async () => (await import('./commands/accounts.ts')).createWorkspace,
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
			workspace: {
				type: 'string',
				value: '<id>',
				description: 'The workspace, in an application with workspaces.',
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
		inApplication: true,
		load: async () => (await import('./commands/accounts.ts')).provisionAdmin,
	},
	{
		name: 'auth:reset-mfa',
		description: 'Reset a recovered account’s MFA and revoke its credentials',
		arguments: [{ name: 'account-email', description: 'The recovered account' }],
		examples: ['bun strata auth:reset-mfa ada@example.test'],
		guide: 'auth.md',
		inApplication: true,
		load: async () => (await import('./commands/accounts.ts')).resetMfa,
	},
	{
		name: 'encryption:rotate',
		description: 'Re-encrypt every encrypted column under the active KMS key',
		examples: ['bun strata encryption:rotate'],
		notes: 'Reruns skip rows that already use the active key.',
		guide: 'encryption.md',
		inApplication: true,
		load: async () => (await import('./commands/accounts.ts')).rotateEncryption,
	},
];

/** Whether the directory of `app` offers the command. */
function offered(command: CommandDefinition, app: StrataAppConfig): boolean {
	const { inApplication, capability } = command;

	return (
		(!inApplication || Boolean(app.application)) &&
		(capability === undefined || app.capabilities?.[capability] !== false)
	);
}

/** A command the application declares, in the shape of the CLI's own. */
function declaredDefinition(
	name: string,
	command: ApplicationCommandMap[string],
): CommandDefinition {
	const { description, arguments: expected, options, examples } = command;

	return {
		name,
		description,
		arguments: expected,
		options,
		examples,
		load: async () => (app, input) => runApplicationCommand(app, command, input),
	};
}

/** The commands of this directory: the CLI's own and those the application declares. */
function commandRegistry(
	app: StrataAppConfig,
	declared: ApplicationCommandMap = {},
): Readonly<Record<string, CommandDefinition>> {
	return Object.fromEntries(
		[
			...COMMAND_DEFINITIONS.filter((definition) => offered(definition, app)),
			...Object.entries(declared).map(([name, command]) => declaredDefinition(name, command)),
		].map((definition) => [definition.name, definition]),
	);
}

/** The definition of a command of the CLI, available in this directory or not. */
function commandDefinition(name: string): CommandDefinition | undefined {
	return COMMAND_DEFINITIONS.find((definition) => definition.name === name);
}

export { COMMAND_DEFINITIONS, commandDefinition, commandRegistry };
