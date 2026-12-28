import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { inspect } from 'node:util';

import { DB } from '#core/database/model';
import { isModelClass, modelTable } from '#core/database/modelAuthoring';

import { bootCommand, commandContext } from '../projectCommands.ts';
import type { CommandInput, StrataAppConfig } from '../types.ts';
import { withApplication } from '../withApplication.ts';

import { assertDevelopment } from './development.ts';
import {
	evaluate,
	isIncomplete,
	sessionBindings,
	splitStatements,
	type Statement,
} from './tinkerProgram.ts';

/** The terminal of a session; tests pass their own streams. */
interface TinkerStreams {
	readonly input?: NodeJS.ReadableStream & { readonly isTTY?: boolean };
	readonly output?: NodeJS.WritableStream;
	/** Ends the process when an interrupted statement may still keep it alive. */
	readonly exit?: () => void;
}

const PROMPT = 'strata> ';

/** A line starting like this cannot begin a statement, so it continues the one above it. */
const CONTINUATION =
	/^\s*(\.(?!exit\s*$)|[?:,)\]}|&^=<>*%+]|-|\/(?![/*])|!=|(else|catch|finally|instanceof|in)\b)/;

const COMMENT_ONLY = /^\s*(\/\/.*|\/\*.*\*\/\s*)?$/;

/** A statement abandoned by Ctrl-C or Ctrl-D. */
class Interrupted extends Error {}

/** A value's property, or undefined when reading it throws. */
function read(value: object, key: string): unknown {
	try {
		return Reflect.get(value, key);
	} catch {
		return undefined;
	}
}

/** Model instances keep their attributes private: print those a response would carry. */
function presentable(value: unknown, depth = 0): unknown {
	if (typeof value !== 'object' || value === null || depth > 3) {
		return value;
	}

	if (Array.isArray(value)) {
		return value.map((entry) => presentable(entry, depth + 1));
	}

	const toJSON: unknown = Reflect.get(value, 'toJSON');

	if (typeof toJSON === 'function' && isModelClass(value.constructor)) {
		return Reflect.apply(toJSON, value, []);
	}

	return Object.getPrototypeOf(value) === Object.prototype
		? Object.fromEntries(
				Object.entries(value).map(([key, entry]) => [key, presentable(entry, depth + 1)]),
			)
		: value;
}

/** How a result prints. A value that cannot be read does not fail the statement that made it. */
function printable(value: unknown, colors: boolean): string {
	let shown = value;

	try {
		shown = presentable(value);
	} catch {
		// A getter threw: inspect names it without reading it.
	}

	try {
		return inspect(shown, { depth: 4, colors });
	} catch {
		return '[value could not be printed]';
	}
}

/** The message of a thrown value and of each of its causes. */
function describeError(error: unknown): string {
	const lines: string[] = [];

	let current = error;

	while (current !== undefined && lines.length < 8) {
		const error: Error | undefined = Error.isError(current) ? current : undefined;

		const text = error
			? `${read(error, 'name')}: ${read(error, 'message')}`
			: `Thrown: ${printable(current, false)}`;

		lines.push(lines.length ? `Caused by: ${text}` : text);
		current = error && read(error, 'cause');
	}

	return lines.join('\n');
}

/** A table name as an identifier: `audit_logs` is `AuditLogs`. */
function tableKey(table: string): string {
	const key = table.replace(/(^|[^A-Za-z0-9]+)([A-Za-z0-9])/g, (_, __, letter: string) =>
		letter.toUpperCase(),
	);

	return /^[A-Za-z]/.test(key) ? key : `Model${key}`;
}

/**
 * Every registered model under a unique name: its class name, or its table's where the class has
 * none of its own, as a bare `defineModel` does.
 */
function namedModels(registered: readonly object[]) {
	const taken = new Set<string>();

	return [...new Set(registered)].map((model) => {
		const className = String(Object.getOwnPropertyDescriptor(model, 'name')?.value ?? '');

		const definition: unknown = isModelClass(model) ? modelTable(model) : read(model, 'table');

		const table = String(read(Object(definition), 'name'));

		const renamed = className === '' || className === 'AuthoredModel';

		const base = renamed ? tableKey(table) : className;

		let key = base;

		for (let next = 2; taken.has(key); next++) {
			key = `${base}_${next}`;
		}

		taken.add(key);

		return { model, key, table, renamed };
	});
}

/** The names a statement sees, and what `help()` says about them. */
function sessionScope(
	registered: readonly object[],
	helpers: Readonly<Record<string, unknown>>,
	output: NodeJS.WritableStream,
): Record<string, unknown> {
	const models = namedModels(registered);

	const scope: Record<string, unknown> = Object.assign(Object.create(null), helpers);

	const reserved = new Set([...Object.keys(helpers), 'models', 'help']);

	const direct = models.filter(({ key }) => !reserved.has(key) && !(key in globalThis));

	const hidden = models.filter((model) => !direct.includes(model));

	const renamed = models.filter((model) => model.renamed);

	scope.models = Object.freeze(Object.fromEntries(models.map(({ key, model }) => [key, model])));

	for (const { key, model } of direct) {
		scope[key] = model;
	}

	const names = (entries: readonly { key: string }[], prefix = '') =>
		entries.map(({ key }) => `${prefix}${key}`).join(', ');

	scope.help = () => {
		const lines = [
			'app, models, withDatabase(work), withWorkspace(id, work), help()',
			'Input starting with { is an object when it reads as one, else a block.',
			'Assigning an undeclared name keeps it for this session.',
			`Models: ${names(direct) || 'none by name'}`,
			hidden.length && `Only through models, the name being taken: ${names(hidden, 'models.')}`,
			renamed.length &&
				`Named after their table, having no class name: ${renamed.map(({ key, table }) => `${key} (${table})`).join(', ')}`,
		];

		output.write(`${lines.filter(Boolean).join('\n')}\n`);
	};

	return scope;
}

/** Runs one statement; false when it failed, which has been reported. */
type Run = (statement: Statement) => Promise<boolean>;

/** Run a whole program statement by statement, stopping at the first failure. */
async function runScript(source: string, run: Run, failed: () => boolean): Promise<void> {
	const lines = source.split(/\r?\n/);

	// `.exit` ends the program, unless it is text inside an unfinished string or comment.
	const exit = lines.findIndex(
		(line, index) => line.trim() === '.exit' && !isIncomplete(lines.slice(0, index).join('\n')),
	);

	const program = (exit < 0 ? lines : lines.slice(0, exit)).join('\n');

	const statements = splitStatements(program);

	// As in any script, a function can be called above its declaration.
	const ordered = [
		...statements.filter(({ hoisted }) => hoisted),
		...statements.filter(({ hoisted }) => !hoisted),
	];

	for (const statement of ordered) {
		if (!(await run(statement)) || failed()) {
			return;
		}
	}
}

/** Whether the next line that says anything, among those already typed, continues the last. */
function continues(queued: readonly string[]): boolean {
	const next = queued.find((line) => !COMMENT_ONLY.test(line));

	return next !== undefined && CONTINUATION.test(next);
}

interface Session {
	readonly run: Run;
	readonly report: (error: unknown) => void;
	/** Abandon the running statement; false when none is running. */
	readonly interrupt: () => boolean;
}

async function runPrompt(
	streams: Required<Pick<TinkerStreams, 'input' | 'output'>>,
	{ run, report, interrupt }: Session,
): Promise<void> {
	const { input, output } = streams;

	const terminal = createInterface({ input, output, terminal: true, prompt: PROMPT });

	const queued: string[] = [];

	let buffer: string[] = [];

	let closed = false;

	let leaving = false;

	let wake: (() => void) | undefined;

	const reset = () => {
		buffer = [];
		terminal.setPrompt(PROMPT);
	};

	terminal.on('line', (line) => {
		queued.push(line);
		wake?.();
	});
	// Ctrl-D leaves, abandoning a running statement.
	terminal.on('close', () => {
		closed = true;
		leaving = interrupt();
		wake?.();
	});
	// Ctrl-C abandons a running statement, or else discards the input being typed.
	terminal.on('SIGINT', () => {
		if (!interrupt()) {
			reset();
			output.write('\n');
			terminal.prompt();
		}
	});

	output.write('Strata tinker. help() lists what is in scope; .exit quits.\n');
	terminal.prompt();

	while (!leaving) {
		const line = queued.shift();

		if (line === undefined) {
			if (closed) {
				break;
			}

			await new Promise<void>((resolve) => {
				wake = resolve;
			});

			continue;
		}

		if (line.trim() === '.exit') {
			break;
		}

		buffer.push(line);

		while (continues(queued)) {
			buffer.push(queued.shift() ?? '');
		}

		try {
			const code = buffer.join('\n');

			if (isIncomplete(code)) {
				terminal.setPrompt('... ');
			} else {
				reset();

				for (const statement of splitStatements(code)) {
					if (!(await run(statement))) {
						break;
					}
				}
			}
		} catch (error) {
			reset();
			report(error);
		}

		if (!closed) {
			terminal.prompt();
		}
	}

	terminal.close();
}

async function readAll(input: NodeJS.ReadableStream): Promise<string> {
	let source = '';

	for await (const chunk of input) {
		source += String(chunk);
	}

	return source;
}

/** `bun strata tinker`: a prompt, a piped program or `--execute <code>` in the booted application. */
async function run(
	app: StrataAppConfig,
	{ options, environment }: CommandInput,
	{ input = process.stdin, output = process.stdout, exit = process.exit }: TinkerStreams = {},
): Promise<void> {
	assertDevelopment('tinker', environment);

	const execute = options.execute === undefined ? undefined : String(options.execute);

	const interactive = execute === undefined && input.isTTY === true;

	let current: { controller: AbortController; aborted: Promise<never> } | undefined;

	let abandoned = false;

	/** `work`, unless the running statement is interrupted first. */
	const abortable = <T>(work: T | PromiseLike<T>) =>
		current ? Promise.race([work, current.aborted]) : Promise.resolve(work);

	const interrupt = () => {
		if (!current) {
			return false;
		}

		abandoned = true;
		current.controller.abort();

		return true;
	};

	await withApplication(
		() => bootCommand(app, environment),
		async (application) => {
			const context = commandContext(application, () => current?.controller.signal);

			let failed = false;

			const report = (error: unknown) => {
				const text = `${error instanceof Interrupted ? 'Interrupted' : describeError(error)}\n`;

				if (interactive) {
					output.write(text);
				} else {
					failed = true;
					process.stderr.write(text);
					process.exitCode = 1;
				}
			};

			// Models work inside withDatabase too, not only at the top level of a statement.
			const withDatabase: typeof context.withDatabase = (work) =>
				context.withDatabase((database, accounts) =>
					DB.run(database, () => abortable(work(database, accounts))),
				);

			const withWorkspace: typeof context.withWorkspace = (id, work) =>
				context.withWorkspace(id, (session, accounts) => abortable(work(session, accounts)));

			const bindings = sessionBindings(
				sessionScope(application.models, { app: context.app, withDatabase, withWorkspace }, output),
			);

			const evaluateStatement: Run = async ({ source, expression }) => {
				const controller = new AbortController();

				const aborted = new Promise<never>((_resolve, reject) => {
					controller.signal.addEventListener('abort', () => reject(new Interrupted()));
				});

				current = { controller, aborted };

				try {
					// Each statement gets a model scope of its own; withWorkspace opens a workspace's inside it.
					const result = await withDatabase(async () => {
						const { value } = await evaluate(source, bindings, join(app.root, 'tinker.ts'));

						// Boxed again: the invocation must not adopt what the statement only declared.
						return { value: expression ? await value : undefined };
					});

					if (result.value !== undefined) {
						output.write(`${printable(result.value, interactive)}\n`);
					}

					return true;
				} catch (error) {
					report(controller.signal.aborted ? new Interrupted() : error);

					return false;
				} finally {
					current = undefined;
				}
			};

			// A rejection or timer the prompt did not await must not end the session.
			process.on('unhandledRejection', report);
			process.on('uncaughtException', report);

			try {
				if (interactive) {
					await runPrompt({ input, output }, { run: evaluateStatement, report, interrupt });
				} else {
					await runScript(execute ?? (await readAll(input)), evaluateStatement, () => failed);
				}
			} catch (error) {
				report(error);
			} finally {
				process.off('unhandledRejection', report);
				process.off('uncaughtException', report);
			}
		},
	);

	if (abandoned) {
		exit();
	}
}

export type { TinkerStreams };
export { run };
