/**
 * Reads and edits one property of the object passed to a definition call, such as
 * `defineAuth({ ... })`, without touching any other byte of the file.
 */
import { closing, OPENING, type Token, tokenize } from './sourceText.ts';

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

	const end = closing(tokens, open);

	if (end < 0) {
		return 'code';
	}

	let found: Token[] | 'absent' | 'code' = 'absent';

	let spread = false;

	for (let index = open + 1; index < end; index++) {
		const text = tokens[index]?.text ?? '';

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

		if (OPENING.has(text)) {
			index = closing(tokens, index);
		}
	}

	// Without the property written, only the spread could have set it.
	return found === 'absent' && spread ? 'code' : found;
}

function valueFrom(tokens: readonly Token[], from: number): Token[] {
	let end = from;

	for (; end < tokens.length; end++) {
		const text = tokens[end]?.text ?? '';

		if (text === ',' || text === '}') {
			break;
		}

		if (OPENING.has(text)) {
			end = closing(tokens, end);
		}
	}

	return tokens.slice(from, end);
}

/** `on` and `off` are literals this module can rewrite; anything else is the application's code. */
type PropertyState = 'on' | 'off' | 'absent' | 'code';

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

	const close = closing(tokens, open);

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
