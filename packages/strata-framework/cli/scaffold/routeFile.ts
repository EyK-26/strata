/** Add one route to a `defineRoutes({ ... })` file without touching what is already written. */
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';

import { type Token, tokenize } from '../configProperty.ts';

interface RouteImport {
	/** The exported name; absent for a default export. */
	readonly name?: string;
	/** The name the routes file binds it to. */
	readonly local: string;
	readonly from: string;
}

interface RouteEntry {
	readonly key: string;
	/** The builder of `@getstrata/framework/routes` the declaration calls. */
	readonly builder: string;
	readonly declaration: string;
	readonly imports: readonly RouteImport[];
}

const ROUTES_MODULE = '@getstrata/framework/routes';

const OPEN = new Set(['{', '[', '(']);

const CLOSE = new Set(['}', ']', ')']);

/** The object of the one `defineRoutes({ ... })` call, unless it already has `key`. */
function routeObject(source: string, key: string) {
	const tokens = tokenize(source);

	const calls = tokens.flatMap((token, index) =>
		token.text === 'defineRoutes' &&
		tokens[index + 1]?.text === '(' &&
		tokens[index + 2]?.text === '{'
			? [index + 2]
			: [],
	);

	const [open] = calls;

	if (open === undefined || calls.length > 1) {
		return;
	}

	let depth = 0;

	for (let index = open; index < tokens.length; index++) {
		const text = tokens[index]?.text ?? '';

		const before = tokens[index - 1]?.text;

		if (depth === 1 && (before === '{' || before === ',')) {
			if (text.replace(/^['"]|['"]$/g, '') === key) {
				return;
			}
		}

		depth += OPEN.has(text) ? 1 : CLOSE.has(text) ? -1 : 0;

		if (depth === 0) {
			const close = tokens[index];

			const last = tokens[index - 1];

			return close && last && tokens[index + 1]?.text === ')' ? { close, last, tokens } : undefined;
		}
	}
}

const importLine = ({ name, local, from }: RouteImport) =>
	`import ${name ? `{ ${name === local ? name : `${name} as ${local}`} }` : local} from ${JSON.stringify(from)};`;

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

	let depth = 0;

	for (let index = 0; index < tokens.length; index++) {
		const text = tokens[index]?.text ?? '';

		depth += OPEN.has(text) ? 1 : CLOSE.has(text) ? -1 : 0;

		if (depth !== 0 || text !== 'import' || ['(', '.'].includes(tokens[index + 1]?.text ?? '')) {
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

		// `import type` binds no value that the route could call.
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

/** `source` with the builder and the other names of `entry` imported. */
function withImports(source: string, { builder, imports }: RouteEntry): string {
	const declarations = importDeclarations(tokenize(source));

	const routes = declarations.filter(({ from, braces }) => from === ROUTES_MODULE && braces);

	const bound = routes.some(({ braces }) =>
		braces?.inner.some(
			(token, index, inner) =>
				token.text === builder &&
				inner[index + 1]?.text !== 'as' &&
				inner[index - 1]?.text !== 'type',
		),
	);

	const added = imports.map(importLine);

	const braces = routes[0]?.braces;

	const edits: { at: number; text: string }[] = [];

	if (!bound && braces) {
		const last = braces.inner.at(-1);

		// Right after the last name, so that a comment behind it stays a comment.
		edits.push({
			at: (last ?? braces.open).end,
			text: `${!last ? ' ' : last.text === ',' ? ' ' : ', '}${builder}`,
		});
	} else if (!bound) {
		added.unshift(`import { ${builder} } from "${ROUTES_MODULE}";`);
	}

	const end = declarations.at(-1)?.end;

	const lines = added.join('\n');

	if (end === undefined) {
		edits.push({ at: 0, text: `${lines}\n` });
	} else {
		// On a line of their own, past a comment that shares the line of the last import.
		const rest = /^[ \t]*(\/\/[^\n]*)?\n/.exec(source.slice(end));

		edits.push(
			rest ? { at: end + rest[0].length, text: `${lines}\n` } : { at: end, text: `\n${lines}` },
		);
	}

	return edits
		.sort((a, b) => b.at - a.at)
		.reduce((edited, { at, text }) => `${edited.slice(0, at)}${text}${edited.slice(at)}`, source);
}

/** Whether `source` is a module that parses, with no name bound twice. */
function parses(source: string): boolean {
	try {
		new Bun.Transpiler({ loader: 'ts' }).transformSync(source);

		return true;
	} catch {
		return false;
	}
}

/** Whether the file already imports exactly what `wanted` names, under the name it wants. */
function imported(
	declarations: readonly ImportDeclaration[],
	{ name, local, from }: RouteImport,
): boolean {
	return declarations.some(
		(declaration) =>
			declaration.from === from &&
			name === local &&
			declaration.braces?.inner.some(
				(token, index, inner) =>
					token.text === local &&
					inner[index + 1]?.text !== 'as' &&
					inner[index - 1]?.text !== 'type',
			) === true,
	);
}

/** `source` with the route added, or undefined when the file is not one this can edit. */
function withRoute(source: string, entry: RouteEntry): string | undefined {
	const object = routeObject(source, entry.key);

	if (!object) {
		return;
	}

	const declarations = importDeclarations(object.tokens);

	const imports = entry.imports.filter((wanted) => !imported(declarations, wanted));

	if (object.tokens.some((token) => imports.some(({ local }) => token.text === local))) {
		return;
	}

	const { close, last } = object;

	const comma = last.text === ',' || last.text === '{' ? '' : ',';

	const between = source.slice(last.end, close.start).replace(/[ \t]+$/, '');

	const edited = `${source.slice(0, last.end)}${comma}${between}${between.endsWith('\n') ? '' : '\n'}  ${entry.key}: ${entry.declaration},\n${source.slice(close.start)}`;

	const result = withImports(edited, { ...entry, imports });

	return parses(result) ? result : undefined;
}

/** `source` as the application's formatter writes it, or undefined when it cannot say. */
async function formatted(path: string, source: string): Promise<string | undefined> {
	const formatter = Bun.spawn(
		[process.execPath, 'fmt', '--no-script', `--stdin-filepath=${path}`],
		{ stdin: new Blob([source]), stdout: 'pipe', stderr: 'ignore' },
	);

	const [status, output] = await Promise.all([
		formatter.exited,
		new Response(formatter.stdout).text(),
	]);

	return status === 0 && output.trim() ? output : undefined;
}

/**
 * Add the route to `path`. A file that cannot be edited is left alone and the error says what to
 * write in it.
 */
async function addRoute(path: string, entry: RouteEntry): Promise<void> {
	const source = lstatSync(path, { throwIfNoEntry: false })?.isFile()
		? readFileSync(path, 'utf8')
		: undefined;

	const edited = source === undefined ? undefined : withRoute(source, entry);

	if (source === undefined || edited === undefined) {
		throw new Error(
			`The route was not added. Add it to defineRoutes({ ... }) in ${path} yourself:\n${[
				...entry.imports.map(importLine),
				`  ${entry.key}: ${entry.declaration},`,
			].join('\n')}`,
		);
	}

	// A file that was formatted stays formatted; any other keeps the bytes it has.
	const tidy =
		(await formatted(path, source)) === source ? await formatted(path, edited) : undefined;

	writeFileSync(path, tidy ?? edited);
}

export { addRoute };
