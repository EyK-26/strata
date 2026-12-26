/**
 * Rewrite the `fields: { ... }` object of one `defineModel` call, leaving every other byte as it
 * is. Only plain `name: field.kind()` entries are rewritten; anything else is refused.
 */
import type { Drift } from './modelSchema.ts';
import { fieldSource } from './scaffold/renderFields.ts';

interface Token {
	readonly text: string;
	readonly start: number;
	readonly end: number;
}

interface Entry {
	readonly name: string;
	readonly start: number;
	/** The declaring expression. */
	readonly value: { readonly start: number; readonly end: number };
	/** End of the trailing comma, when there is one. */
	readonly comma?: number;
}

interface Edit {
	readonly start: number;
	readonly end: number;
	readonly text: string;
}

/** A model file whose `fields` block cannot be rewritten safely. */
class UnsupportedFields extends Error {}

const TOKEN =
	/(?<space>\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(?<text>'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`|[A-Za-z_$][A-Za-z0-9_$]*|\d[\w.]*|=>|\.\.\.|\S)/y;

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

/** The index of the bracket that closes the one at `open`. */
function closing(tokens: readonly Token[], open: number): number {
	let depth = 0;

	for (let index = open; index < tokens.length; index++) {
		const text = tokens[index]?.text ?? '';

		depth += OPENING.has(text) ? 1 : CLOSING.has(text) ? -1 : 0;

		if (depth === 0) {
			return index;
		}
	}

	throw new UnsupportedFields('the file has unbalanced brackets');
}

/** The value token index of each own property of the object opening at `open`. */
function properties(tokens: readonly Token[], open: number): Map<string, number> {
	const found = new Map<string, number>();

	const end = closing(tokens, open);

	for (let index = open + 1; index < end; index++) {
		const text = tokens[index]?.text ?? '';

		if (OPENING.has(text)) {
			index = closing(tokens, index);
		} else if (tokens[index + 1]?.text === ':') {
			found.set(text.replace(/^["']|["']$/g, ''), index + 2);
		}
	}

	return found;
}

/** The `{` of the `fields` object in the model declaration over `table`. */
function fieldsBlock(tokens: readonly Token[], table: string): number {
	const blocks = tokens.flatMap((token, index) => {
		// The account model's table is the framework's, so its call names none.
		const account = token.text === 'defineAccountModel';

		if (
			(token.text !== 'defineModel' && !account) ||
			tokens[index + 1]?.text !== '(' ||
			tokens[index + 2]?.text !== '{'
		) {
			return [];
		}

		const options = properties(tokens, index + 2);

		const named = account ? 'users' : tokens[options.get('table') ?? -1]?.text.slice(1, -1);

		const fields = options.get('fields');

		return named === table && fields !== undefined && tokens[fields]?.text === '{' ? [fields] : [];
	});

	const [block, another] = blocks;

	if (block === undefined || another !== undefined) {
		throw new UnsupportedFields(
			`it needs exactly one defineModel({ table: "${table}", fields: { ... } }) with literal values`,
		);
	}

	return block;
}

const KIND = '(?:string|number|boolean|timestamp|date|binary|json(?:<.*>)?)';

const ENCRYPTED_FIELD = /^encrypted\((?:\{[^{}]*\})?\)(?:\.nullable\(\))?$/;

const PLAIN_FIELD = new RegExp(`^field\\.${KIND}\\(\\)(?:\\.nullable\\(\\))?$`);

const WRAPPED_FIELD = new RegExp(`^field\\.nullable\\(field\\.${KIND}\\(\\)\\)$`);

function parseEntries(source: string, tokens: readonly Token[], open: number): Entry[] {
	const end = closing(tokens, open);

	const entries: Entry[] = [];

	let index = open + 1;

	for (let key = tokens[index]; key && index < end; key = tokens[++index]) {
		let last = index;

		let angle = 0;

		for (; last < end; last++) {
			const text = tokens[last]?.text ?? '';

			if (OPENING.has(text)) {
				last = closing(tokens, last);
				continue;
			}

			angle += text === '<' ? 1 : text === '>' ? -1 : 0;

			if (text === ',' && angle <= 0) {
				break;
			}
		}

		const first = tokens[index + 2];

		const final = tokens[last - 1];

		const expression = tokens
			.slice(index + 2, last)
			.map((token) => token.text)
			.join('');

		if (
			!/^(?:[A-Za-z_$]|["'])/.test(key.text) ||
			tokens[index + 1]?.text !== ':' ||
			!first ||
			!final ||
			![PLAIN_FIELD, WRAPPED_FIELD, ENCRYPTED_FIELD].some((form) => form.test(expression))
		) {
			throw new UnsupportedFields(
				`the entry "${source.slice(key.start, final?.end ?? key.end)}" is not a plain name: field.kind() declaration`,
			);
		}

		const comma = last < end ? tokens[last]?.end : undefined;

		entries.push({
			name: key.text.replace(/^["']|["']$/g, ''),
			start: key.start,
			value: { start: first.start, end: final.end },
			...(comma === undefined ? {} : { comma }),
		});
		index = last;
	}

	return entries;
}

/** The new expression for a field whose column differs, keeping type arguments when it can. */
function replacement(current: string, expected: NonNullable<Drift['expected']>): string {
	const inner = /^field\s*\.\s*nullable\s*\(([\s\S]*)\)$/.exec(current)?.[1]?.trim() ?? current;

	const bare = inner.replace(/\s*\.\s*nullable\s*\(\s*\)$/, '');

	if (bare.startsWith('encrypted') && expected.type === 'string') {
		return expected.nullable ? `${bare}.nullable()` : bare;
	}

	if (!bare.replace(/\s/g, '').startsWith(`field.${expected.type}`)) {
		return fieldSource(expected.type, expected.nullable);
	}

	return expected.nullable ? `field.nullable(${bare})` : bare;
}

/** A one-line object, written again from its entries. */
function inlineBlock(entries: readonly string[]): string {
	return `{ ${entries.join(', ')} }`;
}

/** The end of the line an entry ends on, when nothing but a comment shares it. */
function lineEnd(source: string, entry: Entry): number {
	const lineStart = source.lastIndexOf('\n', entry.start) + 1;

	const after = entry.comma ?? entry.value.end;

	const rest = /^[ \t]*(?:\/\/[^\r\n]*)?(?=\r?\n)/.exec(source.slice(after))?.[0];

	if (source.slice(lineStart, entry.start).trim() || rest === undefined) {
		throw new UnsupportedFields(`field ${entry.name} does not have a line to itself`);
	}

	return after + rest.length;
}

/** Edits to a block with one entry per line: replace values, drop lines, append lines. */
function lineEdits(
	source: string,
	entries: readonly Entry[],
	removed: ReadonlySet<string | undefined>,
	values: ReadonlyMap<string, string>,
	added: readonly string[],
	block: { readonly start: number; readonly end: number },
	eol: string,
): Edit[] {
	const edits: Edit[] = [];

	for (const entry of entries) {
		const value = values.get(entry.name);

		if (removed.has(entry.name)) {
			const start = source.lastIndexOf('\n', entry.start) + 1;

			const end = source.indexOf('\n', lineEnd(source, entry)) + 1;

			edits.push({ start, end, text: '' });
		} else if (value !== undefined) {
			edits.push({ ...entry.value, text: value });
		}
	}

	const anchor = entries.findLast((entry) => !removed.has(entry.name));

	if (added.length && anchor) {
		const at = lineEnd(source, anchor);

		const indent = source.slice(source.lastIndexOf('\n', anchor.start) + 1, anchor.start);

		edits.push({
			start: at,
			end: at,
			text: added.map((line) => `${eol}${indent}${line},`).join(''),
		});

		if (anchor.comma === undefined) {
			edits.push({ start: anchor.value.end, end: anchor.value.end, text: ',' });
		}
	} else if (added.length) {
		// No entry to follow: they open the block, one level inside its closing brace.
		const closingLine = source.slice(source.lastIndexOf('\n', block.end - 1) + 1, block.end - 1);

		const indent = `${closingLine}${source.includes('\n\t') ? '\t' : '  '}`;

		const at = block.start + 1;

		edits.push({
			start: at,
			end: at,
			text: added.map((line) => `${eol}${indent}${line},`).join(''),
		});
	}

	return edits;
}

interface Rewrite {
	readonly source: string;
	/** Comment lines directly above a removed field, which stay in the source. */
	readonly comments: readonly { readonly field: string; readonly text: string }[];
	/** The `fields` object before and after. */
	readonly before: string;
	readonly after: string;
}

function commentsAbove(source: string, entry: Entry): string[] {
	const above = source.slice(0, source.lastIndexOf('\n', entry.start)).split('\n');

	const found: string[] = [];

	for (let line = above.pop()?.trim(); line && /^(?:\/\/|\/\*|\*)|\*\/$/.test(line);) {
		found.unshift(line);
		line = above.pop()?.trim();
	}

	return found;
}

/** Apply the drift of one model to its source. Throws {@link UnsupportedFields}. */
function rewriteFields(
	source: string,
	table: string,
	primaryKey: string,
	drift: readonly Drift[],
): Rewrite {
	const tokens = tokenize(source);

	const open = fieldsBlock(tokens, table);

	const entries = parseEntries(source, tokens, open);

	const removed = new Set(
		drift.filter((item) => item.problem === 'missing-column').map((item) => item.field),
	);

	if (removed.has(primaryKey)) {
		throw new UnsupportedFields(`the table has no primary key column ${primaryKey}`);
	}

	const edits: Edit[] = [];

	const changed = new Map(
		drift.flatMap((item) =>
			(item.problem === 'type' || item.problem === 'nullability') && item.expected
				? [[item.field, item.expected] as const]
				: [],
		),
	);

	for (const name of [...removed, ...changed.keys()]) {
		if (!entries.some((entry) => entry.name === name)) {
			throw new UnsupportedFields(`field ${name} is not written in the fields object`);
		}
	}

	const values = new Map<string, string>();

	for (const { name, value } of entries) {
		const expected = changed.get(name);

		if (expected) {
			values.set(name, replacement(source.slice(value.start, value.end), expected));
		}
	}

	const added = drift.flatMap((item) =>
		item.problem === 'missing-field' && item.field !== undefined && item.expected
			? [`${item.field}: ${fieldSource(item.expected.type, item.expected.nullable)}`]
			: [],
	);

	const start = tokens[open]?.start ?? 0;

	const end = tokens[closing(tokens, open)]?.end ?? 0;

	const block = source.slice(start, end);

	if (!block.includes('\n')) {
		if (block.includes('/*')) {
			throw new UnsupportedFields('its one-line fields object holds a comment');
		}

		edits.push({
			start,
			end,
			text: inlineBlock([
				...entries
					.filter((entry) => !removed.has(entry.name))
					.map((entry) => {
						const value =
							values.get(entry.name) ?? source.slice(entry.value.start, entry.value.end);

						return `${source.slice(entry.start, entry.value.start)}${value}`;
					}),
				...added,
			]),
		});
	} else {
		const eol = source.includes('\r\n') ? '\r\n' : '\n';

		edits.push(...lineEdits(source, entries, removed, values, added, { start, end }, eol));
	}

	// From the end, so earlier offsets stay valid.
	const result = edits
		.sort((a, b) => b.start - a.start || b.end - a.end)
		.reduce((text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end), source);

	if (result === source) {
		throw new UnsupportedFields('nothing in its fields object could be changed');
	}

	new Bun.Transpiler({ loader: 'ts' }).transformSync(result);

	const rewritten = tokenize(result);

	const at = fieldsBlock(rewritten, table);

	const after = result.slice(rewritten[at]?.start, rewritten[closing(rewritten, at)]?.end);

	const comments = entries
		.filter((entry) => removed.has(entry.name) && block.includes('\n'))
		.flatMap((entry) => commentsAbove(source, entry).map((text) => ({ field: entry.name, text })));

	return { source: result, before: block, after, comments };
}

export { rewriteFields, tokenize, UnsupportedFields };
