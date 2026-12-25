/**
 * Reads and edits one property of the object passed to a definition call, such as
 * `defineAuth({ ... })`, without touching any other byte of the file.
 */

export interface Token {
	readonly text: string;
	readonly start: number;
	readonly end: number;
}

const TOKEN =
	/(\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)|('(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`)|([A-Za-z_$][\w$]*|\d[\w.]*)|(\.\.\.|=>|[\s\S])/g;

/** Comments and blank space are dropped; a string is one token, so its text is never read as code. */
export function tokenize(source: string): Token[] {
	return [...source.matchAll(TOKEN)]
		.filter((match) => match[1] === undefined)
		.map((match) => ({
			text: match[0],
			start: match.index,
			end: match.index + match[0].length,
		}));
}

const OPEN = new Set(['{', '[', '(']);

const CLOSE = new Set(['}', ']', ')']);

/** `source` with each comment replaced by a space, so that code is never found in one. */
export function withoutComments(source: string): string {
	return source.replace(TOKEN, (token, blank: string | undefined) =>
		blank === undefined ? token : ' ',
	);
}

/** The value tokens of `name` in the one `call({ ... })` of `source`. */
function propertyValue(source: string, call: string, name: string): Token[] | 'absent' | 'code' {
	const tokens = tokenize(source);

	const calls = tokens.flatMap((token, index) =>
		token.text === call && tokens[index + 1]?.text === '(' && tokens[index + 2]?.text === '{'
			? [index + 2]
			: [],
	);

	const [open] = calls;

	if (open === undefined || calls.length > 1) {
		return 'code';
	}

	let depth = 0;

	let found: Token[] | 'absent' | 'code' = 'absent';

	let spread = false;

	for (let index = open; index < tokens.length; index++) {
		const text = tokens[index]?.text ?? '';

		if (depth === 1) {
			// A spread after the property may override it; a value written later overrides one.
			if (text === '...') {
				spread = true;
				found = found === 'absent' ? found : 'code';
			}

			const before = tokens[index - 1]?.text;

			if ((before === '{' || before === ',') && text.replace(/^['"]|['"]$/g, '') === name) {
				if (tokens[index + 1]?.text !== ':' || found !== 'absent') {
					return 'code';
				}

				found = valueFrom(tokens, index + 2);
			}
		}

		depth += OPEN.has(text) ? 1 : CLOSE.has(text) ? -1 : 0;

		if (depth === 0) {
			// Without the property written, only the spread could have set it.
			return found === 'absent' && spread ? 'code' : found;
		}
	}

	return 'code';
}

function valueFrom(tokens: readonly Token[], from: number): Token[] {
	const value: Token[] = [];

	let depth = 0;

	for (const token of tokens.slice(from)) {
		if (depth === 0 && (token.text === ',' || token.text === '}')) {
			break;
		}

		depth += OPEN.has(token.text) ? 1 : CLOSE.has(token.text) ? -1 : 0;
		value.push(token);
	}

	return value;
}

/** `on` and `off` are literals this module can rewrite; anything else is the application's code. */
export type PropertyState = 'on' | 'off' | 'absent' | 'code';

export function readFlag(source: string, call: string, name: string, item?: string): PropertyState {
	const value = propertyValue(source, call, name);

	if (typeof value === 'string') {
		return value;
	}

	const text = value.map((token) => token.text);

	if (item === undefined) {
		// An options object switches a capability on too.
		return text.length === 1 && text[0] === 'true'
			? 'on'
			: text.length === 1 && text[0] === 'false'
				? 'off'
				: text[0] === '{'
					? 'on'
					: 'code';
	}

	if (text[0] !== '[' || text.at(-1) !== ']') {
		return 'code';
	}

	const items = text.slice(1, -1).filter((entry) => entry !== ',');

	if (!items.every((entry) => /^['"][\w-]+['"]$/.test(entry))) {
		return 'code';
	}

	return items.some((entry) => entry.slice(1, -1) === item) ? 'on' : 'off';
}

/** `source` with `name: value` added as the last property of the one `call({ ... })`. */
export function addProperty(source: string, call: string, name: string, value: string): string {
	const tokens = tokenize(source);

	const open = tokens.findIndex(
		(token, index) =>
			token.text === '{' && tokens[index - 1]?.text === '(' && tokens[index - 2]?.text === call,
	);

	let depth = 0;

	const close = tokens.findIndex((token, index) => {
		if (index < open) {
			return false;
		}

		depth += OPEN.has(token.text) ? 1 : CLOSE.has(token.text) ? -1 : 0;

		return depth === 0;
	});

	const [first, last] = [tokens[open + 1], tokens[close - 1]];

	if (open < 0 || !first || !last) {
		return source;
	}

	const indent = /\n([ \t]*)$/.exec(source.slice(0, first.start))?.[1] ?? '\t';

	const separator = last.text === ',' || last.text === '{' ? '' : ',';

	return `${source.slice(0, last.end)}${separator}\n${indent}${name}: ${value},${source.slice(last.end)}`;
}

/** `source` with the property switched on, or undefined when it is not a literal that is off. */
export function switchOn(
	source: string,
	call: string,
	name: string,
	item?: string,
): string | undefined {
	const value = propertyValue(source, call, name);

	const [first, second] = typeof value === 'string' ? [] : value;

	if (!first || readFlag(source, call, name, item) !== 'off') {
		return;
	}

	if (item === undefined) {
		return `${source.slice(0, first.start)}true${source.slice(first.end)}`;
	}

	const quote = second?.text.startsWith("'") ? "'" : '"';

	const separator = second?.text === ']' ? '' : ', ';

	return `${source.slice(0, first.end)}${quote}${item}${quote}${separator}${source.slice(first.end)}`;
}
