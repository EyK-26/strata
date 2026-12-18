import type { CommandContracts } from '../types.ts';

/** Commands the published CLI registers, and the starter's generated application commands. */
const descriptions: Record<string, string> = {
	help: 'List available commands',
	dev: 'HTTP dev server; discovery additions restart it; --migrate is opt-in; workers run separately',
	start: 'HTTP server; --migrate applies migrations first; workers run separately',
	run: 'Run a TypeScript file with the application preload',
	migrate: 'Apply pending migrations; --seed also runs the seed entry',
	'migrate:status': 'List applied, pending and missing migration definitions',
	'migrate:rollback':
		'Roll back the most recent migration batch; requires --force outside local and test',
	'migrate:fresh': 'Development/test only: reset and migrate the database; supports --seed',
	'make:model': 'Model class in src/models with optional -mfsc and --resource',
	'make:controller': 'Controller class in src/http/controllers with optional --resource',
	'make:middleware': 'HTTP middleware in src/http/middleware',
	'make:event': 'Domain event in src/events',
	'make:notification': 'Mail notification in src/notifications',
	'make:mail': 'Markdown mail builder in src/mail',
	'make:seeder': 'Database seed function in src/db/seeders',
	'make:provider': 'Application provider in src/providers',
	'make:command': 'CLI command in src/cli/commands',
	'make:resource': 'JSON resource in src/http/resources',
	'make:test': 'Feature test in tests/feature or --unit for tests/unit',
	'make:rule': 'Validation rule in src/rules',
	'make:exception': 'HTTP exception in src/exceptions',
	'make:observer': 'Model lifecycle observer in src/observers',
	'make:request': 'FormRequest class in src/http/requests',
	'make:policy': 'Policy class in src/policies',
	'make:module': 'Optional domain grouping with model, controller and routes',
	'make:factory': 'Typed factory scaffold; supply record defaults and invocation-owned persistence',
	'make:migration': 'Create a timestamped migration with up/down methods',
	'make:job': 'Create a discoverable queue job in src/jobs',
	'make:listener': 'Create a discoverable event listener in src/listeners',
	'make:view': 'Create a server-rendered React page',
	'queue:work': 'Poll Redis for queued jobs; requires REDIS_URL',
	'outbox:failed': 'List failed deliveries, optionally limited by a row count',
	'outbox:replay': 'Requeue one failed delivery by event ID and listener name',
	'outbox:prune': 'Delete a bounded batch of completed events past retention',
	'outbox:work':
		'Poll SQL for durable listener deliveries; requires migrations and registered listeners',
	'queue:failed': 'List failed jobs',
	'queue:retry': 'Retry a failed job by id',
	'queue:flush-failed': 'Delete failed jobs; requires --force',
	'queue:quarantined': 'List quarantined queue messages',
	'queue:forget-quarantined': 'Delete one quarantined message by id',
	'queue:flush-quarantined': 'Delete quarantined messages; requires --force',
	'queue:recover-quarantined':
		'Record messages quarantined during a storage outage as failed jobs; requires --force',
	'openapi:generate': 'Generate the OpenAPI contract',
	'openapi:validate': 'Validate the OpenAPI contract',
	'openapi:check': 'Check the generated OpenAPI contract against the checked-in contract',
	'schedule:run': 'Run due scheduled tasks once',
	'secrets:check':
		'Check this environment against the production settings and secrets rules, without booting',
	'auth:provision-admin': 'Provision an initial administrator through explicit application policy',
	'encryption:rotate':
		'Re-encrypt stored account fields under the active KMS key, resuming from the last checkpoint',
};

/** Every command accepts it; a failure otherwise prints only the error's message. */
const VERBOSE_HELP =
	'Add --verbose to any command to print the full error, with its causes and stack, when it fails.';

function commandDescription(command: string, contracts?: CommandContracts): string | undefined {
	if (contracts && Object.hasOwn(contracts, command)) {
		return contracts[command]?.description;
	}

	return Object.hasOwn(descriptions, command) ? descriptions[command] : undefined;
}

function printHelp(commandNames: string[], contracts?: CommandContracts): void {
	const unique = [...new Set(commandNames)].sort();

	const list = unique
		.map((name) => {
			const command = name.split(' ')[0] ?? name;

			const description = commandDescription(command, contracts) ?? 'Application-defined command';

			return `- ${name} — ${description}`;
		})
		.join('\n');

	const workers = unique.filter((name) => name === 'queue:work' || name === 'outbox:work');

	const guidance = workers.length
		? `\n\nBackground workers are explicit. Run ${workers.map((name) => `bun strata ${name}`).join(' and ')} in separate terminals when your app uses those mechanisms. Use the same application configuration as HTTP. dev/start do not start workers. Idle polling is normal; startup output is not a dependency health check.`
		: '';

	console.log(`Available commands:\n${list}${guidance}\n\n${VERBOSE_HELP}`);
}

export {
	commandDescription,
	descriptions as publishedCommandDescriptions,
	printHelp,
	VERBOSE_HELP,
};
