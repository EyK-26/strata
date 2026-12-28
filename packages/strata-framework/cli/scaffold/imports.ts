/** The imports of a source file: what they bind already, and one more name. */
import { readFileSync } from 'node:fs';

import { closing, OPENING, type Token, tokenize } from '../sourceText.ts';

/** Whether a file already binds what a printed line would import: a second import won't compile. */
function isImported(file: string, name: string): boolean {
	const word = `(?<![\\w$])${name}(?![\\w$]|\\s+as\\s)`;

	return new RegExp(
		`^import\\s+(?:type\\s+)?(?:${word}|(?:[\\w$]+\\s*,\\s*)?\\{[^}]*${word}[^}]*\\}\\s*from)`,
		'm',
	).test(readFileSync(file, 'utf8'));
}

interface ImportDeclaration {
	/** The module it reads from, without quotes. */
	readonly from: string;
	/** Where the declaration ends, past its semicolon. */
	readonly end: number;
	/** The tokens between `{` and `}`, and those two. */
	readonly braces?: { readonly open: Token; readonly close: Token; readonly inner: Token[] };
}

/** The import declarations of the file: never one that a comment or a string only mentions. */
function importDeclarations(tokens: readonly Token[]): ImportDeclaration[] {
	const found: ImportDeclaration[] = [];

	for (let index = 0; index < tokens.length; index++) {
		const text = tokens[index]?.text ?? '';

		// A declaration stands outside every bracket.
		if (OPENING.has(text)) {
			const end = closing(tokens, index);

			index = end < 0 ? tokens.length : end;
			continue;
		}

		if (text !== 'import' || ['(', '.'].includes(tokens[index + 1]?.text ?? '')) {
			continue;
		}

		const at = tokens.findIndex((token, next) => next > index && /^['"]/.test(token.text));

		const module = tokens[at];

		// `import Alias = Other.Name` imports no module: the next string belongs to other code.
		if (!module || (at !== index + 1 && tokens[at - 1]?.text !== 'from')) {
			continue;
		}

		const first = tokens.findIndex((token, next) => next > index && token.text === '{');

		const last = tokens.findIndex((token, next) => next > first && token.text === '}');

		const [open, close] = [tokens[first], tokens[last]];

		// `import type` binds no value.
		const braces =
			open && close && first > index && first < at && tokens[index + 1]?.text !== 'type'
				? { open, close, inner: tokens.slice(first + 1, last) }
				: undefined;

		const semicolon = tokens[at + 1];

		const end = semicolon?.text === ';' ? semicolon.end : module.end;

		found.push({ from: module.text.slice(1, -1), end, braces });
		index = at;
	}

	return found;
}

/** Whether the declaration binds the value `name` under its own name. */
function importsValue({ braces }: ImportDeclaration, name: string): boolean {
	return (
		braces?.inner.some(
			(token, index, inner) =>
				token.text === name && inner[index + 1]?.text !== 'as' && inner[index - 1]?.text !== 'type',
		) === true
	);
}

/**
 * `source` with the value `name` of the module `from` imported, in the import that the file has of
 * it or in one of its own, and `lines` after the last import.
 */
function withImport(
	source: string,
	name: string,
	from: string,
	lines: readonly string[] = [],
): string {
	const declarations = importDeclarations(tokenize(source));

	const own = declarations.filter((declared) => declared.from === from && declared.braces);

	const bound = own.some((declared) => importsValue(declared, name));

	const braces = own[0]?.braces;

	const added = [...lines];

	const edits: { at: number; text: string }[] = [];

	if (!bound && braces) {
		const last = braces.inner.at(-1);

		// Right after the last name, so that a comment behind it stays a comment.
		edits.push({
			at: (last ?? braces.open).end,
			text: `${!last ? ' ' : last.text === ',' ? ' ' : ', '}${name}`,
		});
	} else if (!bound) {
		added.unshift(`import { ${name} } from "${from}";`);
	}

	if (added.length) {
		const eol = source.includes('\r\n') ? '\r\n' : '\n';

		const text = added.join(eol);

		const end = declarations.at(-1)?.end ?? 0;

		// On a line of their own, past a comment that shares the line of the last import.
		const rest = end ? /^[ \t]*(\/\/[^\n]*)?\r?\n/.exec(source.slice(end))?.[0] : '';

		edits.push(
			rest === undefined
				? { at: end, text: `${eol}${text}` }
				: { at: end + rest.length, text: `${text}${eol}` },
		);
	}

	return edits
		.sort((x, y) => y.at - x.at)
		.reduce((edited, { at, text }) => `${edited.slice(0, at)}${text}${edited.slice(at)}`, source);
}

export { importDeclarations, importsValue, isImported, withImport };
