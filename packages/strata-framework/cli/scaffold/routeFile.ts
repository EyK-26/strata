/** Add one route to a `defineRoutes({ ... })` file without touching what is already written. */
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';

import { closing, OPENING, tokenize } from '../sourceText.ts';

import { importDeclarations, importsValue, withImport } from './imports.ts';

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

	const end = closing(tokens, open);

	for (let index = open + 1; index < end; index++) {
		const text = tokens[index]?.text ?? '';

		const before = tokens[index - 1]?.text;

		if ((before === '{' || before === ',') && text.replace(/^['"]|['"]$/g, '') === key) {
			return;
		}

		if (OPENING.has(text)) {
			index = closing(tokens, index);
		}
	}

	const close = tokens[end];

	const last = tokens[end - 1];

	return close && last && tokens[end + 1]?.text === ')' ? { close, last, tokens } : undefined;
}

const importLine = ({ name, local, from }: RouteImport) =>
	`import ${name ? `{ ${name === local ? name : `${name} as ${local}`} }` : local} from ${JSON.stringify(from)};`;

/** Whether `source` is a module that parses, with no name bound twice. */
function parses(source: string): boolean {
	try {
		new Bun.Transpiler({ loader: 'ts' }).transformSync(source);

		return true;
	} catch {
		return false;
	}
}

/** `source` with the route added, or undefined when the file is not one this can edit. */
function withRoute(source: string, entry: RouteEntry): string | undefined {
	const object = routeObject(source, entry.key);

	if (!object) {
		return;
	}

	const declarations = importDeclarations(object.tokens);

	// Only what the file does not import yet, under the name the route uses.
	const imports = entry.imports.filter(
		({ name, local, from }) =>
			name !== local ||
			!declarations.some((declared) => declared.from === from && importsValue(declared, local)),
	);

	if (object.tokens.some((token) => imports.some(({ local }) => token.text === local))) {
		return;
	}

	const { close, last } = object;

	const comma = last.text === ',' || last.text === '{' ? '' : ',';

	const between = source.slice(last.end, close.start).replace(/[ \t]+$/, '');

	const edited = `${source.slice(0, last.end)}${comma}${between}${between.endsWith('\n') ? '' : '\n'}  ${entry.key}: ${entry.declaration},\n${source.slice(close.start)}`;

	const result = withImport(edited, entry.builder, ROUTES_MODULE, imports.map(importLine));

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
