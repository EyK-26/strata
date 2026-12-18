import { effectiveAppEnv, type EnvRecord, isProductionEnv } from '@getstrata/core/runtime/appEnv';

import { commandDescription, VERBOSE_HELP } from './commands/help.ts';

interface CommandSyntax {
	usage?: string;
	flags?: readonly string[];
	/** Options that take a separate argument, optionally also accepting =value. */
	values?: readonly string[];
	inline?: readonly string[];
	maxPositionals?: number;
	confirmDeletion?: boolean;
	/** Outside local, development and test environments the command runs only with --force. */
	confirmOutsideLocal?: boolean;
	literalPositionals?: boolean;
}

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

const scaffoldName: CommandSyntax = { usage: '<Name>', maxPositionals: 1 };

const rollback: CommandSyntax = {
	usage:
		'[--force]\nOutside local, development and test environments, --force confirms the rollback.',
	flags: ['--force'],
	confirmOutsideLocal: true,
};

const syntax: Record<string, CommandSyntax> = {
	new: {
		usage:
			'[app-name] [options]\nIn-place options: --frontend api|react, --template api|react, --env <file>.\nRun bunx create-strata --help to see project options.',
		flags: [...newFlags, '--no-mfa', '--no-email-verification'],
		values: [...newValues, ...newInPlaceValues, '--database', '--auth'],
		inline: [...newValues, ...newInPlaceValues, '--database', '--auth'],
		maxPositionals: 1,
	},
	dev: { usage: '[--migrate]', flags: ['--migrate'] },
	start: { usage: '[--migrate]', flags: ['--migrate'] },
	run: { usage: '<file> [script arguments]', maxPositionals: 1 },
	migrate: { usage: '[--seed]', flags: ['--seed'] },
	'migrate:fresh': { usage: '[--seed]', flags: ['--seed'] },
	'migrate:rollback': rollback,
	rollback,
	'make:model': {
		...scaffoldName,
		usage:
			'<Name|Group/Name> [--table=name] [--primary-key=id] [--key-type=number|string] [-mfsc] [--resource]\n-m --migration, -f --factory, -s --seeder, -c --controller. Combine as -mfsc.',
		flags: ['--migration', '--factory', '--seeder', '--controller', '--resource'],
		inline: ['--table', '--primary-key', '--key-type'],
	},
	'make:controller': { ...scaffoldName, usage: '<Name> [--resource]', flags: ['--resource'] },
	'make:test': { ...scaffoldName, usage: '<Name> [--unit]', flags: ['--unit'] },
	'make:module': {
		...scaffoldName,
		usage: '<Name> [--with-web|--web] [--rls]',
		flags: ['--with-web', '--web', '--rls'],
	},
	'make:view': { ...scaffoldName, usage: '<name|group/name[.tsx]>' },
	'make:listener': { usage: '<Name> <event>', maxPositionals: 2 },
	'queue:retry': { usage: '<id>', maxPositionals: 1 },
	'queue:quarantined': { usage: '[limit]', maxPositionals: 1 },
	'queue:forget-quarantined': { usage: '<id>', maxPositionals: 1 },
	'queue:flush-failed': { usage: '--force', flags: ['--force'], confirmDeletion: true },
	'queue:flush-quarantined': { usage: '--force', flags: ['--force'], confirmDeletion: true },
	'queue:recover-quarantined': { usage: '--force', flags: ['--force'], confirmDeletion: true },
	'outbox:failed': { usage: '[limit]', maxPositionals: 1 },
	'outbox:replay': {
		usage: '[--] <event-id> <listener>',
		maxPositionals: 2,
		literalPositionals: true,
	},
	'outbox:prune': { usage: '[retention-days] [limit]', maxPositionals: 2 },
	'auth:provision-admin': {
		usage: '--email <address> --name <name> --password-stdin [--tenant <id>]',
		flags: ['--password-stdin'],
		values: ['--email', '--name', '--tenant'],
	},
};

function commandSyntax(command: string): CommandSyntax | undefined {
	if (Object.hasOwn(syntax, command)) {
		return syntax[command];
	}

	if (commandDescription(command)) {
		return command.startsWith('make:') ? scaffoldName : {};
	}

	return undefined;
}

function printCommandHelp(command: string): void {
	const usage = commandSyntax(command)?.usage;

	console.log(
		`Usage: bun strata ${command}${usage ? ` ${usage}` : ''}\n${commandDescription(command) ?? 'Application-defined command'}\n${VERBOSE_HELP}`,
	);
}

function parseCommandArguments(command: string, raw: string[]) {
	const syntax = commandSyntax(command);

	const separator = syntax?.literalPositionals ? raw.indexOf('--') : -1;

	const literalArgs = separator < 0 ? [] : raw.slice(separator + 1);

	const tokens = separator < 0 ? raw : raw.slice(0, separator);

	// The script owns everything after its path, including flags named --help and --verbose.
	const scriptIndex = command === 'run' ? tokens.findIndex((arg) => !arg.startsWith('-')) : -1;

	const options = scriptIndex < 0 ? tokens : tokens.slice(0, scriptIndex + 1);

	const scriptArgs = scriptIndex < 0 ? [] : tokens.slice(scriptIndex + 1);

	const values = syntax?.values;

	const args: string[] = [];

	let help = false;

	let verbose = false;

	for (let index = 0; index < options.length; index++) {
		const arg = options[index];

		if (arg === '--help' || arg === '-h') {
			help = true;
		} else if (arg === '--verbose') {
			verbose = true;
		} else if (arg !== undefined) {
			args.push(arg);
			const value = options[index + 1];

			if (values?.includes(arg) && value !== undefined && !value.startsWith('--')) {
				args.push(value);
				index++;
			}
		}
	}

	return { args, literalArgs, scriptArgs, help, verbose };
}

function validateCommandArguments(
	command: string,
	args: string[],
	literalPositionals: number,
	environment: EnvRecord,
): void {
	const contract = commandSyntax(command);

	if (!contract) {
		// Application-defined commands retain their existing argument contract.
		return;
	}

	let positional = literalPositionals;

	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? '';

		if (!arg.startsWith('-')) {
			positional++;
			continue;
		}

		if (contract.values?.includes(arg)) {
			const value = args[index + 1];

			if (!value || value.startsWith('--')) {
				throw new Error(`Missing value for ${command} option ${arg}.`);
			}

			index++;
			continue;
		}

		const flag = arg.split('=', 1)[0] ?? arg;

		if (
			contract.flags?.includes(arg) ||
			(arg !== flag && contract.inline?.includes(flag)) ||
			(command === 'make:model' && /^-[mfsc]+$/.test(arg))
		) {
			continue;
		}

		if (arg !== flag && contract.flags?.includes(flag)) {
			throw new Error(
				`${command} option ${flag} does not take a value; pass ${flag} on its own. Use --help for usage.`,
			);
		}

		const usage = command === 'migrate:fresh' ? ' migrate:fresh supports only --seed.' : '';

		throw new Error(`Unknown option for ${command}: ${flag}.${usage} Use --help for usage.`);
	}

	if (positional > (contract.maxPositionals ?? 0)) {
		throw new Error(`${command} received too many arguments. Use --help for usage.`);
	}

	if (contract.confirmDeletion && (args.length !== 1 || args[0] !== '--force')) {
		throw new Error(`${command} requires exactly one --force option to confirm deletion.`);
	}

	if (contract.confirmOutsideLocal && isProductionEnv(environment) && !args.includes('--force')) {
		throw new Error(
			`${command} changes the database schema in the ${effectiveAppEnv(environment)} environment; pass --force to confirm.`,
		);
	}
}

export { parseCommandArguments, printCommandHelp, validateCommandArguments };
