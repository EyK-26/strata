import { effectiveAppEnv, type EnvRecord, isProductionEnv } from '@getstrata/core/runtime/appEnv';

import { closest } from './suggest.ts';
import type { CommandArgument, CommandContract, CommandOption } from './types.ts';

/** A command line the definition refuses. Its message is all an operator needs: no stack. */
class UsageError extends Error {}

/** What follows `bun strata` in the usage line: `name <required> [optional] --needed [options]`. */
function usageLine(command: string, contract: CommandContract): string {
	const named = (argument: CommandArgument) => {
		const name = `${argument.name}${argument.variadic ? '...' : ''}`;

		return argument.optional ? `[${name}]` : `<${name}>`;
	};

	const options = Object.entries(contract.options ?? {});

	const parts = [
		command,
		...(contract.arguments ?? []).map(named),
		...options.flatMap(([name, option]) => (option.required ? [optionSyntax(name, option)] : [])),
		...(options.some(([, option]) => !option.required) ? ['[options]'] : []),
		...(contract.passThrough ? ['[arguments...]'] : []),
		...(contract.forwardsRest ? ['[-- <bun options>]'] : []),
	];

	return parts.join(' ');
}

/** `--name <value>` or `--name[=<value>]`, as help and the usage line print it. */
function optionSyntax(name: string, option: CommandOption): string {
	const value = option.value ?? '<value>';

	if (option.type === 'string') {
		return `--${name} ${value}`;
	}

	return option.optionalValue ? `--${name}[=${value}]` : `--${name}`;
}

/** The option `token` names, by its long name or its single letter. */
function findOption(contract: CommandContract, token: string) {
	const options = contract.options ?? {};

	const long = token.startsWith('--') ? token.slice(2).split('=', 1)[0] : undefined;

	const name =
		long === undefined
			? Object.keys(options).find((key) => `-${options[key]?.short}` === token)
			: Object.hasOwn(options, long)
				? long
				: undefined;

	const option = name === undefined ? undefined : options[name];

	return option && name !== undefined ? { name, option } : undefined;
}

/** Whether `token` is one dash followed only by short flags, as in -mfsc. */
function isShortFlagGroup(contract: CommandContract, token: string): boolean {
	const letters = token.slice(1);

	return (
		/^-[a-z]{2,}$/i.test(token) &&
		[...letters].every((letter) => findOption(contract, `-${letter}`)?.option.type === 'boolean')
	);
}

function parseCommandArguments(raw: string[], contract: CommandContract) {
	const separator = contract.literalPositionals || contract.forwardsRest ? raw.indexOf('--') : -1;

	const literalArgs = separator < 0 ? [] : raw.slice(separator + (contract.forwardsRest ? 0 : 1));

	const tokens = separator < 0 ? raw : raw.slice(0, separator);

	// The script owns everything after its path, including flags named --help and --verbose.
	const scriptIndex = contract.passThrough ? tokens.findIndex((arg) => !arg.startsWith('-')) : -1;

	const own = scriptIndex < 0 ? tokens : tokens.slice(0, scriptIndex + 1);

	const scriptArgs = scriptIndex < 0 ? [] : tokens.slice(scriptIndex + 1);

	const args: string[] = [];

	let help = false;

	let verbose = false;

	for (let index = 0; index < own.length; index++) {
		const arg = own[index] ?? '';

		if (arg === '--help' || arg === '-h') {
			help = true;
		} else if (arg === '--verbose') {
			verbose = true;
		} else {
			args.push(arg);
			const value = own[index + 1];

			if (
				!arg.includes('=') &&
				findOption(contract, arg)?.option.type === 'string' &&
				value !== undefined &&
				!value.startsWith('--')
			) {
				args.push(value);
				index++;
			}
		}
	}

	return { args, literalArgs, scriptArgs, help, verbose };
}

function validateCommandArguments(
	command: string,
	contract: CommandContract,
	args: string[],
	literalPositionals: number,
	environment: EnvRecord,
): void {
	const refuse = (message: string): never => {
		throw new UsageError(
			`${message}\nUsage: bun strata ${usageLine(command, contract)}\nRun bun strata help ${command} for details.`,
		);
	};

	let positional = contract.forwardsRest ? 0 : literalPositionals;

	const given = new Set<string>();

	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? '';

		if (!arg.startsWith('-')) {
			positional++;
			continue;
		}

		const flag = arg.split('=', 1)[0] ?? arg;

		const found = findOption(contract, flag);

		if (!found) {
			if (isShortFlagGroup(contract, arg)) {
				continue;
			}

			const names = Object.keys(contract.options ?? {}).map((name) => `--${name}`);

			const [suggestion] = closest(flag, names);

			refuse(
				`Unknown option for ${command}: ${flag}.${suggestion ? ` Did you mean ${suggestion}?` : ''}`,
			);
			continue;
		}

		given.add(found.name);

		if (found.option.type === 'string') {
			const value = arg === flag ? args[++index] : arg.slice(flag.length + 1);

			if (!value || value.startsWith('--')) {
				refuse(`Missing value for ${command} option ${flag}.`);
			}
		} else if (arg !== flag && !found.option.optionalValue) {
			refuse(`${command} option ${flag} does not take a value; pass ${flag} on its own.`);
		}
	}

	const declared = contract.arguments ?? [];

	if (positional > declared.length && !declared.at(-1)?.variadic) {
		refuse(`${command} received too many arguments.`);
	}

	const missing = declared.filter((argument) => !argument.optional).slice(positional);

	// A script runner words its own missing file.
	if (missing.length && !contract.passThrough) {
		refuse(`${command} requires ${missing.map(({ name }) => `<${name}>`).join(' and ')}.`);
	}

	if (contract.confirmDeletion && (args.length !== 1 || args[0] !== '--force')) {
		refuse(`${command} requires exactly one --force option to confirm deletion.`);
	}

	const needed = Object.entries(contract.options ?? {}).flatMap(([name, option]) =>
		option.required && !given.has(name) ? [optionSyntax(name, option)] : [],
	);

	if (needed.length) {
		refuse(`${command} requires ${needed.join(' and ')}.`);
	}

	if (
		contract.confirmOutsideLocal &&
		isProductionEnv(environment) &&
		// --test never needs confirmation: it is refused wherever this would ask for it.
		!args.includes('--force') &&
		!args.includes('--test')
	) {
		throw new UsageError(
			`${command} changes the database schema in the ${effectiveAppEnv(environment)} environment; pass --force to confirm.`,
		);
	}
}

export { optionSyntax, parseCommandArguments, UsageError, usageLine, validateCommandArguments };
