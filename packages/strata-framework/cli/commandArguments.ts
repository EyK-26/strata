import { parseArgs } from 'node:util';

import { closest } from './suggest.ts';
import type { CommandArgument, CommandContract, CommandLine, CommandOption } from './types.ts';

/** A command line the definition refuses. Its message is all an operator needs: no stack. */
class UsageError extends Error {}

/** What follows `bun strata` in the usage line: `name <required> [optional] --needed [options]`. */
function usageLine(command: string, contract: CommandContract): string {
	const named = (argument: CommandArgument) => {
		return argument.optional ? `[${argument.name}]` : `<${argument.name}>`;
	};

	const options = Object.entries(contract.options ?? {});

	const parts = [
		command,
		...(contract.arguments ?? []).map(named),
		...options.flatMap(([name, option]) => (option.required ? [optionSyntax(name, option)] : [])),
		...(options.some(([, option]) => !option.required) ? ['[options]'] : []),
		...(contract.passThrough ? ['[arguments...]'] : []),
		...(contract.forwardsRest ? ['[bun arguments]'] : []),
	];

	return parts.join(' ');
}

/** `--name` or `--name <value>`, as help and the usage line print it. */
function optionSyntax(name: string, option: CommandOption): string {
	const value = option.value ?? '<value>';

	if (option.type === 'string') {
		return `--${name} ${value}`;
	}

	return `--${name}`;
}

/**
 * `-al=5` as `--alpha --limit=5`, where every letter is a declared flag: `parseArgs` would read the
 * `=` and what follows as part of the value, or as more flags. In `-la=5` the value of `-l` is
 * `a=5`, as `parseArgs` has it.
 */
function longForms(
	declared: ReadonlyMap<string, CommandOption>,
	long: ReadonlyMap<string, string>,
	argv: readonly string[],
): string[] {
	const end = argv.indexOf('--');

	return argv.flatMap((arg, index) => {
		const [, flags = '', value] = /^-([A-Za-z]+)=(.*)$/s.exec(arg) ?? [];

		const names = Array.from(flags, (flag) => long.get(flag) ?? '');

		const last = names.pop();

		if (
			!last ||
			names.some((name) => !name || declared.get(name)?.type === 'string') ||
			(end >= 0 && index > end)
		) {
			return [arg];
		}

		return [...names.map((name) => `--${name}`), `--${last}=${value}`];
	});
}

/** The arguments the parser reads, and those it passes on unread. */
function splitUnread(contract: CommandContract, argv: readonly string[]) {
	if (contract.passThrough) {
		// The script owns everything after its path, including flags named --help and --verbose.
		const script = argv.findIndex((arg) => !arg.startsWith('-'));

		return script < 0
			? { own: argv, rest: [] }
			: { own: argv.slice(0, script + 1), rest: argv.slice(script + 1) };
	}

	if (!contract.forwardsRest) {
		return { own: argv, rest: [] };
	}

	const end = argv.indexOf('--');

	const flags = new Set(['-h', ...[...Object.keys(contract.options ?? {}), 'help', 'verbose']]);

	const own: string[] = [];

	const rest: string[] = [];

	for (const arg of end < 0 ? argv : argv.slice(0, end)) {
		const flag = arg === '-h' ? arg : /^--([^=]+)/.exec(arg)?.[1];

		(flag !== undefined && flags.has(flag) ? own : rest).push(arg);
	}

	return { own, rest: end < 0 ? rest : [...rest, ...argv.slice(end + 1)] };
}

/**
 * Reads one command line by the command's definition, converting each value and refusing what the
 * definition does not allow. `help` is answered whatever else the line says.
 */
function parseCommandLine(
	command: string,
	contract: CommandContract,
	argv: readonly string[],
): CommandLine {
	const refuse = (message: string): never => {
		throw new UsageError(
			`${message}\nUsage: bun strata ${usageLine(command, contract)}\nRun bun strata help ${command} for details.`,
		);
	};

	const declared = new Map(Object.entries(contract.options ?? {}));

	const split = splitUnread(contract, argv);

	/** The long name of each short flag. */
	const long = new Map([['h', 'help']]);

	for (const [name, { short }] of declared) {
		if (short !== undefined) {
			long.set(short, name);
		}
	}

	const own = longForms(declared, long, split.own);

	const { tokens } = parseArgs({
		args: own,
		strict: false,
		allowPositionals: true,
		tokens: true,
		options: {
			...Object.fromEntries(
				[...declared].map(([name, { type, short }]) => [
					name,
					short === undefined ? { type } : { type, short },
				]),
			),
			help: { type: 'boolean', short: 'h' },
			verbose: { type: 'boolean' },
		},
	});

	const named = tokens.filter((token) => token.kind === 'option');

	// A string option does not take the next argument when that is another option.
	const isOption = (value: string) =>
		value.startsWith('--') ||
		(/^-./.test(value) && Array.from(value.slice(1)).every((flag) => long.has(flag)));

	const given = (name: string, short?: string) =>
		named.some(
			(token) =>
				(token.name === name && token.value === undefined) ||
				(token.inlineValue === false && (token.value === `--${name}` || token.value === short)),
		);

	const help = given('help', '-h');

	const verbose = given('verbose');

	const positionals = tokens.flatMap((token) => (token.kind === 'positional' ? [token.value] : []));

	const options: Record<string, string | boolean> = Object.fromEntries(
		[...declared].flatMap(([name, option]) =>
			option.default === undefined ? [] : [[name, option.default]],
		),
	);

	const args = Object.fromEntries(
		(contract.arguments ?? []).map(({ name }, index) => [name, positionals[index]]),
	);

	const line = { args, rest: split.rest, options, help, verbose };

	if (help) {
		return line;
	}

	const seen = new Set<string>();

	for (const { index, name, rawName, value, inlineValue } of named) {
		const option = declared.get(name);

		if (name === 'verbose' && value === undefined) {
			continue;
		}

		if (!option) {
			const names = [...declared.keys()].map((known) => `--${known}`);

			// The argument as written, so that -41 is not reported as -4.
			const written = own[index]?.split('=', 1)[0] ?? rawName;

			const [suggestion] = closest(written, names);

			refuse(
				name === 'help' || name === 'verbose'
					? `${command} option ${rawName} does not take a value; pass ${rawName} on its own.`
					: `Unknown option for ${command}: ${written}.${suggestion ? ` Did you mean ${suggestion}?` : ''}`,
			);
			continue;
		}

		if (seen.has(name)) {
			refuse(`${command} option ${rawName} was given more than once.`);
		}

		seen.add(name);

		if (option.type === 'boolean') {
			if (value !== undefined) {
				refuse(`${command} option ${rawName} does not take a value; pass ${rawName} on its own.`);
			}

			options[name] = true;
		} else if (!value || (inlineValue === false && isOption(value))) {
			refuse(`Missing value for ${command} option ${rawName}.`);
		} else if (option.choices && !option.choices.includes(value)) {
			refuse(`${command} option ${rawName} takes ${option.choices.join(', ')}.`);
		} else {
			options[name] = value;
		}
	}

	const expected = contract.arguments ?? [];

	if (positionals.length > expected.length) {
		refuse(`${command} received too many arguments.`);
	}

	// An empty word, as an unset shell variable leaves it, names nothing.
	const missing = expected.filter((argument, index) => !argument.optional && !positionals[index]);

	if (missing.length) {
		refuse(`${command} requires ${missing.map(({ name }) => `<${name}>`).join(' and ')}.`);
	}

	const needed = [...declared].flatMap(([name, option]) =>
		option.required && !seen.has(name) ? [optionSyntax(name, option)] : [],
	);

	if (needed.length) {
		refuse(`${command} requires ${needed.join(' and ')}.`);
	}

	return line;
}

export { optionSyntax, parseCommandLine, UsageError, usageLine };
