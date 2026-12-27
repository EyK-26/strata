/** The tokens of a TypeScript source, for the commands that edit one without reformatting it. */

interface Token {
	readonly text: string;
	readonly start: number;
	readonly end: number;
}

const TOKEN =
	/(?<space>\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(?<text>'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`|[A-Za-z_$][\w$]*|\d[\w.]*|=>|\.\.\.|\S)/y;

const REGEX = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/y;

/** A `/` after these starts a regular expression rather than a division. */
const BEFORE_REGEX = /^(?:[(,=:[!&|?{};+\-*%<>~^]|=>|return|typeof|case|throw)?$/;

/** The significant tokens of a TypeScript source: comments and white space are skipped. */
function tokenize(source: string): Token[] {
	const tokens: Token[] = [];

	let index = 0;

	while (index < source.length) {
		TOKEN.lastIndex = index;
		let text = TOKEN.exec(source)?.groups?.text;

		if (text === '/' && BEFORE_REGEX.test(tokens.at(-1)?.text ?? '')) {
			REGEX.lastIndex = index;
			text = REGEX.exec(source)?.[0] ?? text;
		}

		if (text === undefined) {
			index = TOKEN.lastIndex || index + 1;
			continue;
		}

		tokens.push({ text, start: index, end: index + text.length });
		index += text.length;
	}

	return tokens;
}

const OPENING = new Set(['(', '{', '[']);

const CLOSING = new Set([')', '}', ']']);

/** The index of the bracket that closes the one at `open`, or -1 when none does. */
function closing(tokens: readonly Token[], open: number): number {
	let depth = 0;

	for (let index = open; index < tokens.length; index++) {
		const text = tokens[index]?.text ?? '';

		depth += OPENING.has(text) ? 1 : CLOSING.has(text) ? -1 : 0;

		if (depth === 0) {
			return index;
		}
	}

	return -1;
}

/** `source` with each comment replaced by a space, so that code is never found in one. */
function withoutComments(source: string): string {
	let result = '';

	let last = 0;

	for (const { text, start, end } of tokenize(source)) {
		result += blank(source.slice(last, start)) + text;
		last = end;
	}

	return result + blank(source.slice(last));
}

const blank = (between: string) => between.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ' ');

export type { Token };
export { closing, OPENING, tokenize, withoutComments };
