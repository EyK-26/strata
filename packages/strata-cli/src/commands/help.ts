/**
 * What `list` and `help` print: every word comes from the command definitions. Output is plain
 * text, and each dynamic string is escaped for the terminal.
 */
import { optionSyntax, usageLine } from '../commandArguments.ts';
import { escapeTerminal } from '../scaffold/literals.ts';
import type { CommandContract, CommandContracts, CommandOption } from '../types.ts';

/** Every command accepts it; a failure otherwise prints only the error's message. */
const VERBOSE_HELP =
	'Add --verbose to any command to print the full error, with its causes and stack, when it fails.';

const GUIDES = 'https://github.com/EyK-26/strata/blob/main/docs/';

/** The width of a terminal that reports none, as when output is piped. */
const DEFAULT_WIDTH = 100;

interface ListOptions {
	/** Heads the commands that have no namespace. */
	readonly application: string;
	readonly namespace?: string;
	readonly width?: number;
}

function terminalWidth(): number {
	return process.stdout.columns || DEFAULT_WIDTH;
}

function namespaceOf(command: string): string {
	const colon = command.indexOf(':');

	return colon < 0 ? '' : command.slice(0, colon);
}

/** Namespaces with their commands, the unnamed one first, everything in name order. */
function grouped(names: readonly string[]): [string, string[]][] {
	const groups = new Map<string, string[]>();

	for (const name of [...new Set(names)].sort()) {
		const namespace = namespaceOf(name);

		groups.set(namespace, [...(groups.get(namespace) ?? []), name]);
	}

	return [...groups].sort(([a], [b]) => a.localeCompare(b));
}

function truncate(text: string, width: number): string {
	return text.length > width ? `${text.slice(0, Math.max(width - 3, 0))}...` : text;
}

/** `text` in lines of at most `width` columns, breaking between words. */
function wrap(text: string, width: number): string[] {
	const lines: string[] = [];

	for (const word of text.split(' ')) {
		const last = lines.at(-1);

		if (last !== undefined && last.length + 1 + word.length <= width) {
			lines[lines.length - 1] = `${last} ${word}`;
		} else {
			lines.push(word);
		}
	}

	return lines;
}

/** Two aligned columns, the second wrapped under itself. */
function columns(rows: readonly (readonly [string, string])[], width: number): string[] {
	const first = Math.max(0, ...rows.map(([label]) => label.length));

	// A narrow terminal still gets readable descriptions.
	const rest = Math.max(width - first - 4, 30);

	return rows.flatMap(([label, text]) =>
		wrap(text, rest).map((line, index) =>
			`  ${(index ? '' : label).padEnd(first)}  ${line}`.trimEnd(),
		),
	);
}

function renderList(
	commands: CommandContracts,
	{ application, namespace, width = terminalWidth() }: ListOptions,
): string {
	const names = Object.keys(commands).filter(
		(name) => namespace === undefined || namespaceOf(name) === namespace,
	);

	const column = Math.max(0, ...names.map((name) => escapeTerminal(name).length));

	const sections = grouped(names).flatMap(([group, members]) => [
		escapeTerminal(group || application),
		...members.map((name) => {
			const description = escapeTerminal(commands[name]?.description ?? '');

			return `  ${escapeTerminal(name).padEnd(column)}  ${truncate(description, width - column - 4)}`;
		}),
	]);

	const workers = ['queue:work', 'outbox:work'].find((name) => Object.hasOwn(commands, name));

	const next = `Next: bun strata help <command>${
		workers && namespace === undefined ? `; for workers, bun strata help ${workers}` : ''
	}.`;

	return [
		'Available commands:',
		'',
		...sections,
		'',
		...wrap(next, width),
		...wrap(VERBOSE_HELP, width),
	].join('\n');
}

/** The data of `list`, for tools. */
function listData(commands: CommandContracts, { application, namespace }: ListOptions) {
	const clean = (value: string) => escapeTerminal(value);

	return {
		application: clean(application),
		commands: grouped(Object.keys(commands))
			.filter(([group]) => namespace === undefined || group === namespace)
			.flatMap(([group, names]) =>
				names.map((name) => {
					const contract: CommandContract = commands[name] ?? { description: '' };

					return {
						name: clean(name),
						namespace: clean(group),
						description: clean(contract.description),
						usage: clean(`bun strata ${usageLine(name, contract)}`),
						arguments: (contract.arguments ?? []).map((argument) => ({
							name: clean(argument.name),
							description: clean(argument.description),
							required: !argument.optional,
							variadic: argument.variadic === true,
						})),
						options: Object.entries(contract.options ?? {}).map(([option, details]) => ({
							name: clean(option),
							syntax: clean(optionSyntax(option, details)),
							short: details.short === undefined ? undefined : clean(details.short),
							default: details.default === undefined ? undefined : clean(details.default),
							required: details.required === true,
							description: clean(details.description),
						})),
						examples: (contract.examples ?? []).map(clean),
						notes: contract.notes === undefined ? undefined : clean(contract.notes),
						guide: contract.guide === undefined ? undefined : GUIDES + clean(contract.guide),
					};
				}),
			),
	};
}

function optionRow(name: string, option: CommandOption): [string, string] {
	const short = option.short === undefined ? '    ' : `-${option.short}, `;

	const fallback = option.default === undefined ? '' : ` (default: ${option.default})`;

	return [
		escapeTerminal(`${short}${optionSyntax(name, option)}`),
		escapeTerminal(`${option.description}${fallback}`),
	];
}

function renderHelp(command: string, contract: CommandContract, width = terminalWidth()): string {
	const section = (title: string, lines: readonly string[]) =>
		lines.length ? ['', `${title}:`, ...lines] : [];

	const prose = (text: string) => wrap(escapeTerminal(text), width - 2).map((line) => `  ${line}`);

	return [
		'Description:',
		...prose(contract.description),
		...section('Usage', [`  bun strata ${escapeTerminal(usageLine(command, contract))}`]),
		...section(
			'Arguments',
			columns(
				(contract.arguments ?? []).map((argument) => [
					escapeTerminal(argument.name),
					escapeTerminal(argument.description),
				]),
				width,
			),
		),
		...section(
			'Options',
			columns(
				Object.entries(contract.options ?? {}).map(([name, option]) => optionRow(name, option)),
				width,
			),
		),
		...section(
			'Examples',
			(contract.examples ?? []).map((example) => `  ${escapeTerminal(example)}`),
		),
		...section('Notes', contract.notes ? prose(contract.notes) : []),
		...section('Guide', contract.guide ? [`  ${escapeTerminal(GUIDES + contract.guide)}`] : []),
		'',
		...wrap(VERBOSE_HELP, width),
	].join('\n');
}

export type { ListOptions };
export { listData, renderHelp, renderList, VERBOSE_HELP };
