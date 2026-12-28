import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
	classifyPostgresFailure,
	connectionLimitAdvice,
	PersistenceError,
} from '../database/errors';
import { type HttpError, toHttpError } from '../errors/http';
import { maskSensitiveText } from '../logging/logger';

import { generateCspNonce } from './contentSecurityPolicy';
import { ApplicationUnavailableError } from './requestError';
import { currentRequestMeta } from './requestMetaContext';

/**
 * What a local or development application shows about a failure it did not expect. The request
 * pipeline sets `developmentErrors` only there; without it nothing here produces output.
 */

interface ErrorFrame {
	readonly function?: string;
	/** Relative to the application root when the file is inside it. */
	readonly file?: string;
	readonly line?: number;
	readonly column?: number;
}

interface LocatedFrame extends ErrorFrame {
	readonly path?: string;
	/** Inside the application root and not a dependency. */
	readonly application: boolean;
}

interface ErrorNode {
	readonly name: string;
	readonly message: string;
	readonly frames: readonly LocatedFrame[];
}

const MAX_CAUSES = 8;

const MAX_FRAMES = 50;

const MAX_EXCERPTS = 10;

const EXCERPT_RADIUS = 5;

const MAX_SOURCE_BYTES = 1_000_000;

const MAX_TEXT = 10_000;

/** The request text a message may hold ends up in the stack, so only this much of it is read. */
const MAX_STACK = 20_000;

const MAX_ROW = 1000;

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']);

function property(value: unknown, key: string): unknown {
	try {
		return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
	} catch {
		return undefined;
	}
}

/** `value` as it may be shown: masked as the logger masks it, and bounded. */
function text(value: unknown): string {
	try {
		return maskSensitiveText(String(value), MAX_TEXT);
	} catch {
		return '[unreadable]';
	}
}

/** `path` relative to `root`, or undefined when it is not inside it. */
function inside(root: string, path: string): string | undefined {
	const found = relative(root, path);

	return found && found !== '..' && !found.startsWith(`..${sep}`) && !isAbsolute(found)
		? found
		: undefined;
}

function dependency(path: string): boolean {
	return path.split(sep).includes('node_modules');
}

/** `file:line:column`, read from the end: a path may hold colons of its own. */
function parseLocation(location: string) {
	const columnAt = location.lastIndexOf(':');

	const lineAt = location.lastIndexOf(':', columnAt - 1);

	const line = location.slice(lineAt + 1, columnAt);

	const column = location.slice(columnAt + 1);

	return lineAt > 0 && /^\d+$/.test(line) && /^\d+$/.test(column)
		? { source: location.slice(0, lineAt), line: Number(line), column: Number(column) }
		: undefined;
}

function parseFrame(entry: string, root: string): LocatedFrame {
	const open = entry.endsWith(')') ? entry.indexOf(' (') : -1;

	const name = open < 0 ? undefined : text(entry.slice(0, open));

	const location = parseLocation(open < 0 ? entry : entry.slice(open + 2, -1));

	if (!location) {
		return { function: name ?? text(entry), application: false };
	}

	const { source, line, column } = location;

	let path: string | undefined;

	try {
		const file = source.startsWith('file://') ? fileURLToPath(source) : source;

		path = isAbsolute(file) ? resolve(file) : undefined;
	} catch {
		path = undefined;
	}

	const local = path === undefined ? undefined : inside(root, path);

	return {
		function: name,
		file: local ?? text(source),
		line,
		column,
		path,
		application: local !== undefined && !dependency(local),
	};
}

/** What follows `at` in a stack row, or undefined for any other row. */
function frameEntry(row: string): string | undefined {
	const bounded = row.slice(0, MAX_ROW);

	const trimmed = bounded.trimStart();

	return trimmed !== bounded && trimmed.startsWith('at ') ? trimmed.slice(3).trim() : undefined;
}

/**
 * The frame rows of `stack`. A stack opens with the message as it was when the error was made;
 * when it opens with the current one (`headed`), every row after it is a frame. A message
 * changed since leaves its old lines in the stack, where they can pass for frames.
 */
function frameEntries(stack: string, message: string): { headed: boolean; entries: string[] } {
	const said = message ? stack.indexOf(message) : -1;

	const end = said + message.length;

	const headed =
		said >= 0 &&
		!stack.slice(0, said).includes('\n') &&
		(end === stack.length || stack[end] === '\n');

	const rows = (headed ? stack.slice(end, end + MAX_STACK) : stack.slice(-MAX_STACK)).split('\n');

	const entries: string[] = [];

	for (let index = rows.length - 1; index >= 0; index--) {
		const row = rows[index] ?? '';

		const entry = frameEntry(row);

		if (entry !== undefined) {
			entries.push(entry);
		} else if (!headed && row.trim()) {
			break;
		}
	}

	return { headed, entries: entries.reverse() };
}

function stackFrames(error: unknown, message: string, root: string): LocatedFrame[] {
	const stack = property(error, 'stack');

	if (typeof stack !== 'string') {
		return [];
	}

	const { headed, entries } = frameEntries(stack, message);

	// Without its path a frame gets no source excerpt: its row may be the message's own text.
	return entries.slice(0, MAX_FRAMES).map((entry) => {
		const frame = parseFrame(entry, root);

		return headed ? frame : { ...frame, path: undefined };
	});
}

/** What an AggregateError collected. */
function collected(error: unknown): unknown[] {
	try {
		const errors: unknown = error instanceof AggregateError ? error.errors : undefined;

		return Array.isArray(errors) ? errors.slice(0, MAX_CAUSES) : [];
	} catch {
		return [];
	}
}

/**
 * The thrown value followed by its causes and the errors it aggregates, nearest first; each
 * appears once.
 */
function errorChain(error: unknown, root: string): ErrorNode[] {
	const values = [error];

	for (let index = 0; index < values.length && values.length <= MAX_CAUSES; index++) {
		const value = values[index];

		for (const next of [property(value, 'cause'), ...collected(value)]) {
			if (next !== undefined && !values.includes(next) && values.length <= MAX_CAUSES) {
				values.push(next);
			}
		}
	}

	return values.map((value) => {
		const object = typeof value === 'object' && value !== null;

		const message = object ? property(value, 'message') : value;

		return {
			name: object ? text(property(value, 'name') ?? 'Object') : typeof value,
			message: message === undefined ? '' : text(message),
			frames: stackFrames(value, typeof message === 'string' ? message : '', root),
		};
	});
}

function databaseHint(node: unknown): string | undefined {
	const failure = classifyPostgresFailure(node);

	const sqlState = failure?.sqlState;

	if (sqlState === '42P01' || sqlState === '42703') {
		return 'The database schema is behind the application. Apply the migrations with `bun strata migrate`.';
	}

	if (sqlState === '42501') {
		return /row-level security/.test(text(property(node, 'message')))
			? 'Row-level security refused the row. Check the workspace it is written for.'
			: 'The database login lacks a privilege. Check its grants, such as src/db/runtimeGrants.ts.';
	}

	if (failure?.kind === 'authentication') {
		return 'PostgreSQL rejected the login. Check the user and password in the database URL.';
	}

	if (failure?.kind === 'pool-timeout') {
		return 'No database connection was available in time. If all of them stayed in use, shorten the work that holds one or raise DB_POOL_MAX; otherwise check that PostgreSQL answers.';
	}

	const advice = connectionLimitAdvice(node);

	if (advice) {
		return `${advice.reason} ${advice.fix}`;
	}

	if (failure?.kind === 'connection') {
		return 'Cannot connect to PostgreSQL. Check the database URL and that the server is running.';
	}

	return undefined;
}

function redisHint(node: unknown): string | undefined {
	const code = property(node, 'code');

	if (typeof code !== 'string' || !code.startsWith('ERR_REDIS_')) {
		return undefined;
	}

	if (/(AUTHENTICATION_FAILED|INVALID_PASSWORD|INVALID_USERNAME)$/.test(code)) {
		return 'Redis rejected the credentials. Check REDIS_URL.';
	}

	return /(CONNECTION_CLOSED|CONNECTION_TIMEOUT|IDLE_TIMEOUT)$/.test(code)
		? 'Cannot connect to Redis. Check REDIS_URL and that the server is running.'
		: undefined;
}

function errorHint(error: unknown): string | undefined {
	if (
		error instanceof PersistenceError &&
		error.code === 'DATABASE_POST_COMMIT_FAILED' &&
		error.data === 'committed'
	) {
		return 'The changes were committed and a follow-up action failed. Do not repeat the request.';
	}

	let current = error;

	for (let depth = 0; depth <= MAX_CAUSES && current !== undefined; depth++) {
		const hint = databaseHint(current) ?? redisHint(current);

		if (hint) {
			return hint;
		}

		current = property(current, 'cause');
	}

	return undefined;
}

/**
 * The application root when this failure may be described: the request runs in a development
 * application and the failure is a 5xx that no code threw as an HTTP refusal.
 */
function developmentRoot(error: unknown, mapped: HttpError): string | undefined {
	const root = currentRequestMeta().developmentErrors?.root;

	// An application that is starting or stopping is not a fault of the code to describe.
	return root !== undefined &&
		mapped.status >= 500 &&
		!toHttpError(error) &&
		!(mapped instanceof ApplicationUnavailableError)
		? root
		: undefined;
}

function publicFrame({ function: name, file, line, column }: LocatedFrame): ErrorFrame {
	return { function: name, file, line, column };
}

/** What to do about the failure, for the log of a development application. */
function developmentErrorHint(error: unknown, mapped: HttpError): string | undefined {
	try {
		return developmentRoot(error, mapped) === undefined ? undefined : errorHint(error);
	} catch {
		return undefined;
	}
}

/** The `debug` member of a JSON error body; undefined when the failure may not be described. */
function developmentErrorDebug(
	error: unknown,
	mapped: HttpError,
): Record<string, unknown> | undefined {
	try {
		const root = developmentRoot(error, mapped);

		if (root === undefined) {
			return undefined;
		}

		const [first, ...causes] = errorChain(error, root);

		return {
			name: first?.name,
			message: first?.message,
			causes: causes.map(({ name, message }) => ({ name, message })),
			frames: first?.frames.map(publicFrame),
			hint: errorHint(error),
		};
	} catch {
		return undefined;
	}
}

/**
 * The lines around `line` of an application source file. Links are resolved before the file is
 * judged, so nothing outside the root, in a dependency or of another kind is ever read.
 */
function sourceExcerpt(root: string, path: string, line: number): string | undefined {
	try {
		const real = realpathSync(path);

		const local = inside(realpathSync(root), real);

		if (local === undefined || dependency(local) || !SOURCE_EXTENSIONS.has(extname(real))) {
			return undefined;
		}

		const stats = statSync(real);

		if (!stats.isFile() || stats.size > MAX_SOURCE_BYTES) {
			return undefined;
		}

		const lines = readFileSync(real, 'utf8').split(/\r?\n/);

		if (lines.at(-1) === '') {
			lines.pop();
		}

		if (line < 1 || line > lines.length) {
			return undefined;
		}

		const first = Math.max(1, line - EXCERPT_RADIUS);

		const last = Math.min(lines.length, line + EXCERPT_RADIUS);

		return lines
			.slice(first - 1, last)
			.map((source, index) => {
				const number = first + index;

				const row = Bun.escapeHTML(
					`${String(number).padStart(String(last).length)} | ${maskSensitiveText(source, 500)}`,
				);

				return number === line ? `<mark>${row}</mark>` : row;
			})
			.join('\n');
	} catch {
		return undefined;
	}
}

function frameLine(frame: LocatedFrame): string {
	const location = frame.file === undefined ? '' : `${frame.file}:${frame.line}`;

	return Bun.escapeHTML([frame.function, location].filter(Boolean).join(' '));
}

function frameList(
	root: string,
	frames: readonly LocatedFrame[],
	budget: { excerpts: number },
): string {
	const blocks: string[] = [];

	let collapsed: string[] = [];

	const collapse = () => {
		if (collapsed.length) {
			const noun = collapsed.length === 1 ? 'frame' : 'frames';

			blocks.push(
				`<details><summary>${collapsed.length} dependency and runtime ${noun}</summary><ul>${collapsed.join('')}</ul></details>`,
			);
			collapsed = [];
		}
	};

	for (const frame of frames) {
		if (!frame.application) {
			collapsed.push(`<li><code>${frameLine(frame)}</code></li>`);
			continue;
		}

		collapse();
		const excerpt =
			budget.excerpts > 0 && frame.path !== undefined && frame.line !== undefined
				? sourceExcerpt(root, frame.path, frame.line)
				: undefined;

		if (excerpt !== undefined) {
			budget.excerpts--;
		}

		blocks.push(
			`<p><code>${frameLine(frame)}</code></p>${excerpt === undefined ? '' : `<pre>${excerpt}</pre>`}`,
		);
	}

	collapse();

	return blocks.join('\n');
}

const STYLE =
	'body{font:1rem/1.5 system-ui,sans-serif;margin:2rem auto;max-width:64rem;padding:0 1rem}' +
	'h1{margin-bottom:0}.message{font-size:1.25rem;white-space:pre-wrap}' +
	'pre{background:#f4f4f5;color:#18181b;overflow:auto;padding:.75rem;tab-size:4}' +
	'mark{background:#fecaca;display:inline-block;min-width:100%}dt{font-weight:600}';

function developmentHtml(
	root: string,
	error: unknown,
	mapped: HttpError,
	request: Request,
	nonce: string,
): string {
	const [first, ...causes] = errorChain(error, root);

	const meta = currentRequestMeta();

	const budget = { excerpts: MAX_EXCERPTS };

	const hint = errorHint(error);

	const facts: [string, string | undefined][] = [
		['Request', `${request.method} ${new URL(request.url).pathname}`],
		['Route', meta.routeTemplate],
		['Request id', meta.requestId],
		['Status', String(mapped.status)],
	];

	const described = (node: ErrorNode, heading: string) =>
		`<${heading}>${Bun.escapeHTML(node.name)}</${heading}>
<p class="message">${Bun.escapeHTML(node.message)}</p>`;

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${Bun.escapeHTML(first?.name ?? 'Error')}</title>
<style nonce="${Bun.escapeHTML(nonce)}">${STYLE}</style>
</head>
<body>
<main>
${first ? described(first, 'h1') : ''}
${hint === undefined ? '' : `<p><strong>Hint:</strong> ${Bun.escapeHTML(hint)}</p>`}
<dl>
${facts.flatMap(([label, value]) => (value === undefined ? [] : [`<dt>${label}</dt><dd>${Bun.escapeHTML(value)}</dd>`])).join('\n')}
</dl>
${first ? frameList(root, first.frames, budget) : ''}
${causes.map((cause) => `<section><p>Caused by</p>\n${described(cause, 'h2')}\n${frameList(root, cause.frames, budget)}</section>`).join('\n')}
<p>This page appears only when APP_ENV is local or development.</p>
</main>
</body>
</html>
`;
}

/**
 * The HTML page for an unexpected failure, or undefined when it may not be shown or cannot be
 * rendered: the caller then answers with the generic page.
 */
function developmentErrorPage(
	error: unknown,
	mapped: HttpError,
	request: Request,
): Response | undefined {
	try {
		const root = developmentRoot(error, mapped);

		if (root === undefined) {
			return undefined;
		}

		const meta = currentRequestMeta();

		const nonce = meta.resolveCspNonce?.() ?? generateCspNonce();

		const policy = `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`;

		const response = new Response(developmentHtml(root, error, mapped, request, nonce), {
			status: mapped.status,
			headers: {
				'Content-Type': 'text/html; charset=utf-8',
				'Content-Security-Policy': policy,
				'Cache-Control': 'no-store',
				'X-Content-Type-Options': 'nosniff',
				'X-Frame-Options': 'DENY',
				'Referrer-Policy': 'strict-origin-when-cross-origin',
			},
		});

		// The security headers middleware keeps this policy instead of the one for pages.
		if (meta.presentation) {
			meta.presentation.contentSecurityPolicy = policy;
		}

		return response;
	} catch {
		return undefined;
	}
}

export { developmentErrorDebug, developmentErrorHint, developmentErrorPage };
