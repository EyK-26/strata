import { effectiveAppEnv, type EnvRecord, isProductionEnv } from '@getstrata/core/runtime/appEnv';

import { commandContract } from './commandDefinitions.ts';
import { VERBOSE_HELP } from './commands/help.ts';
import type { CommandContracts } from './types.ts';

function printCommandHelp(command: string, contracts?: CommandContracts): void {
	const contract = commandContract(command, contracts);

	const usage = contract?.usage;

	console.log(
		`Usage: bun strata ${command}${usage ? ` ${usage}` : ''}\n${contract?.description ?? 'Application-defined command'}\n${VERBOSE_HELP}`,
	);
}

function parseCommandArguments(command: string, raw: string[], contracts?: CommandContracts) {
	const syntax = commandContract(command, contracts);

	const separator = syntax?.literalPositionals ? raw.indexOf('--') : -1;

	const literalArgs = separator < 0 ? [] : raw.slice(separator + 1);

	const tokens = separator < 0 ? raw : raw.slice(0, separator);

	// The script owns everything after its path, including flags named --help and --verbose.
	const scriptIndex = syntax?.passThrough ? tokens.findIndex((arg) => !arg.startsWith('-')) : -1;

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

/** Whether `arg` is one dash followed only by letters of `shortFlags`, as in -mfsc. */
function isShortFlagGroup(arg: string, shortFlags = ''): boolean {
	const letters = arg.slice(1);

	return (
		arg.startsWith('-') &&
		letters !== '' &&
		[...letters].every((letter) => shortFlags.includes(letter))
	);
}

function validateCommandArguments(
	command: string,
	args: string[],
	literalPositionals: number,
	environment: EnvRecord,
	contracts?: CommandContracts,
): void {
	const contract = commandContract(command, contracts);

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
			isShortFlagGroup(arg, contract.shortFlags)
		) {
			continue;
		}

		if (arg !== flag && contract.flags?.includes(flag)) {
			throw new Error(
				`${command} option ${flag} does not take a value; pass ${flag} on its own. Use --help for usage.`,
			);
		}

		const hint = contract.optionHint ? ` ${contract.optionHint}` : '';

		throw new Error(`Unknown option for ${command}: ${flag}.${hint} Use --help for usage.`);
	}

	if (positional > (contract.maxPositionals ?? 0)) {
		throw new Error(`${command} received too many arguments. Use --help for usage.`);
	}

	if (contract.confirmDeletion && (args.length !== 1 || args[0] !== '--force')) {
		throw new Error(`${command} requires exactly one --force option to confirm deletion.`);
	}

	if (
		contract.confirmOutsideLocal &&
		isProductionEnv(environment) &&
		// --test never needs confirmation: it is refused wherever this would ask for it.
		!args.includes('--force') &&
		!args.includes('--test')
	) {
		throw new Error(
			`${command} changes the database schema in the ${effectiveAppEnv(environment)} environment; pass --force to confirm.`,
		);
	}
}

export { parseCommandArguments, printCommandHelp, validateCommandArguments };
