import vm from 'node:vm';

/** What a session may type: TypeScript with static imports, top-level await and declarations. */
const repl = new Bun.Transpiler({ loader: 'ts', replMode: true });

/** The same parser without the prompt's rewrites: one canonical text per program. */
const parser = new Bun.Transpiler({
	loader: 'ts',
	trimUnusedImports: false,
	// A statement with no effect, such as `[1, 2]`, still has a result to print.
	deadCodeElimination: false,
});

interface Statement {
	readonly source: string;
	/** Only an expression has a result to await and print; a declaration's value is left alone. */
	readonly expression: boolean;
	/** A function declaration: a script defines it before running anything. */
	readonly hoisted: boolean;
}

function property(value: unknown, key: string): unknown {
	return Reflect.get(Object(value), key);
}

/** One SyntaxError naming every parse failure and where it is, `skipped` lines above it. */
function syntaxError(error: unknown, skipped = 0): SyntaxError {
	const errors = property(error, 'errors');

	const lines = (Array.isArray(errors) && errors.length ? errors : [error]).map((entry) => {
		const position = property(entry, 'position');

		const at = position
			? `${Number(property(position, 'line')) - skipped}:${property(position, 'column')} `
			: '';

		return `${at}${property(entry, 'message')}`;
	});

	return new SyntaxError(lines.join('\n'));
}

/** How far into the source the parser got before it first failed. */
function reached(error: SyntaxError): number {
	const [, line = 0, column = 0] = /^(\d+):(\d+) /.exec(error.message) ?? [];

	return Number(line) * 1e6 + Number(column);
}

/**
 * The prompt's rewrite of `code`. Input starting with `{` is an object when it reads as one and
 * a block otherwise. When it is neither, the error is that of the reading that got further.
 */
function transpile(code: string): string {
	try {
		return repl.transformSync(code);
	} catch (error) {
		const failure = syntaxError(error);

		if (!code.trimStart().startsWith('{')) {
			throw failure;
		}

		try {
			// After an empty statement a brace can only open a block.
			return repl.transformSync(`;\n${code}`);
		} catch (blockError) {
			const block = syntaxError(blockError, 1);

			throw reached(failure) > reached(block) ? failure : block;
		}
	}
}

/** Whether `code` needs more lines; a SyntaxError when no more lines could help. */
function isIncomplete(code: string): boolean {
	try {
		transpile(code);

		return false;
	} catch (error) {
		const message = String(property(error, 'message'));

		const open =
			/end of file|terminate multi-line comment/.test(message) ||
			// Only a template literal can continue on the next line.
			(message.includes('Unterminated string literal') && code.includes('`'));

		if (open) {
			return true;
		}

		throw error;
	}
}

function parse(source: string): string | undefined {
	try {
		return parser.transformSync(source);
	} catch {
		return undefined;
	}
}

const DECLARATION = /^(const|let|var|function|async function|class|import|export)\b/;

const FUNCTION_DECLARATION = /^(export (default )?)?(async )?function\b/;

/** The helper imports the parser puts above decorators and `using`. */
const HELPERS = /^(\s*import [^\n]* from "bun:wrap";\n)+/;

/** A `using` declaration as the parser lowers it where it stands by itself: a `var` of its own. */
const USING = /^let __bun_temp_ref_\d+\$ = \[\];\ntry \{\n +var [^=\n]+= __using_/;

/** Blanks and comments, which decide nothing about where a statement ends. */
const TRIVIA = /(?:\s|\/\/.*|\/\*[\s\S]*?\*\/)*/y;

/** What can only carry on the statement above it. */
const CARRIES_ON = /^(?:[.,?:=*%<>&|^)\]]|!=|(?:catch|finally|in|instanceof)\b)/;

/** What carries on an expression above it, but begins a statement after a block. */
const MAY_CARRY_ON = /^[([`+\-/]/;

/**
 * Whether the statement `head`, which parses on its own, ends at `end`: what follows does not
 * belong to it. Only `head` and the next token are read, so no statement depends on another.
 */
function endsAt(program: string, head: string, end: number): boolean {
	const terminator = program.charAt(end - 1);

	// A `;` or `}` inside a line comment ends nothing: there a stray `)` goes unnoticed.
	if (terminator !== '\n' && parse(`${head})`) !== undefined) {
		return false;
	}

	TRIVIA.lastIndex = end;
	const skipped = TRIVIA.exec(program)?.[0] ?? '';

	const next = program.slice(end + skipped.length, end + skipped.length + 12);

	// An `else` belongs to the `if` above it, braces or none.
	if (/^else\b/.test(next)) {
		return false;
	}

	if (terminator === ';' || /^(\+\+|--)/.test(next)) {
		return true;
	}

	// `as` and `satisfies` assert a type only on the line of their operand.
	const sameLine = terminator !== '\n' && !skipped.includes('\n');

	if (CARRIES_ON.test(next) || (sameLine && /^(as|satisfies)\b/.test(next))) {
		return false;
	}

	if (!MAY_CARRY_ON.test(next)) {
		return true;
	}

	// An operand beginning the same way: an explicit `;` changes nothing after a finished statement.
	const operand =
		{ '(': '(0)', '[': '[0]', '`': '`0`', '/': '/0/' }[next.charAt(0)] ?? `${next.charAt(0)}0`;

	const joined = parse(`${head}\n${operand}`);

	return joined !== undefined && joined === parse(`${head}\n;${operand}`);
}

/**
 * The top-level statements of a complete program. Each is parsed on its own, and only the lines
 * inside one statement are tried more than once.
 */
function splitStatements(program: string): Statement[] {
	// A program that cannot be parsed fails before any of it runs.
	transpile(program);

	const statements: Statement[] = [];

	let start = 0;

	const take = (end: number, printed: string) => {
		// The printer sets a class off with a blank line.
		const text = printed.replace(HELPERS, '').trimStart();

		// Each statement runs by itself, so the resource would be disposed before the next reads it.
		if (USING.test(text)) {
			throw new SyntaxError(
				'A top-level "using" is not supported: declare it in a block, as in { using lock = acquire(); ... }, or use const and dispose it yourself.',
			);
		}

		statements.push({
			source: program.slice(start, end),
			expression: !DECLARATION.test(text),
			hoisted: FUNCTION_DECLARATION.test(text),
		});
		start = end;
	};

	for (const boundary of program.matchAll(/[;}\n]/g)) {
		const end = boundary.index + 1;

		// A line ending in an opening bracket or comma, outside a comment, ends no statement.
		if (boundary[0] === '\n') {
			const line = program.slice(program.lastIndexOf('\n', end - 2) + 1, end);

			if (/[,([{]\s*$/.test(line) && !line.includes('//')) {
				continue;
			}
		}

		const head = program.slice(start, end);

		const printed = parse(head);

		if (printed && endsAt(program, head, end)) {
			take(end, printed);
		}
	}

	const rest = program.slice(start);

	// An object literal such as `{ a: 1, b: 2 }` is an expression only to the prompt's parser.
	const last = parse(rest) ?? rest;

	if (last.trim()) {
		take(program.length, last);
	}

	return statements;
}

const NAME = String.raw`[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*`;

const ASSIGNED = [
	String.raw`(?<![.#$\p{ID_Continue}])(?<!\b(?:const|let|var) )(${NAME})\s*(?:(?:\*\*|<<|>>>?|&&|\|\||\?\?|[-+*/%&|^])?=(?![=>])|\+\+|--)`,
	String.raw`(?:\+\+|--)\s*(${NAME})(?![$.\[\p{ID_Continue}])`,
	String.raw`\bfor\s*(?:await\s*)?\(\s*(${NAME})\s+(?:of|in)\b`,
].map((pattern) => new RegExp(pattern, 'gu'));

/** The bracket that closes a destructuring pattern, before what assigns to it. */
const PATTERN_END = /[\]}](?=\s*(?:=(?![=>])|of\b|in\b))/g;

/** The text inside the destructuring pattern closed at `end`; empty for `a[i] = …`. */
function patternBefore(code: string, end: number): string {
	let depth = 0;

	for (let index = end; index >= 0; index--) {
		const character = code.charAt(index);

		if (character === ']' || character === '}') {
			depth++;
		} else if ((character === '[' || character === '{') && --depth === 0) {
			const member = character === '[' && /[$)\]\p{ID_Continue}]$/u.test(code.slice(0, index));

			return member ? '' : code.slice(index, end);
		}
	}

	return '';
}

/** The names `code` may assign. Naming too many is harmless; a missed one becomes a global. */
function assignedNames(code: string): string[] {
	const patterns = [...code.matchAll(PATTERN_END)].map(({ index }) => patternBefore(code, index));

	return [
		...ASSIGNED.flatMap((pattern) => [...code.matchAll(pattern)].map((match) => match[1] ?? '')),
		...patterns.flatMap((text) => text.match(new RegExp(NAME, 'gu')) ?? []),
	];
}

/** A `typeof` of a plain name: not of a member, a call or a keyword. */
const TYPEOF_NAME = new RegExp(
	String.raw`(?<![.#$\p{ID_Continue}])typeof (?!(?:void|function|class|await|async|new|typeof|yield|delete|import|super)\b)(${NAME})(?![$\p{ID_Continue}])(?!\s*(?:[.([\x60]|\?\.|=>))`,
	'gu',
);

/** Under a name no program writes, the reader `typeof` goes through. */
const PEEK = '$$typeofRead';

/** What `typeof` sees of a name: undefined where reading it would be a ReferenceError. */
function peek(read: () => unknown): unknown {
	try {
		return read();
	} catch (error) {
		if (error instanceof ReferenceError) {
			return undefined;
		}

		throw error;
	}
}

/**
 * `code` with each `typeof name` reading through `peek`: a claimed name that nothing has
 * assigned throws when read, and `typeof` of it must not. Text that only looks like code, in a
 * string or a comment, is left alone: there a control character does not fail the parse.
 */
function peekTypeof(code: string): string {
	return code.replace(TYPEOF_NAME, (found, name: string, index: number) =>
		parse(`${code.slice(0, index)}\x01${code.slice(index)}`) === undefined
			? `typeof ${PEEK}(() => ${name})`
			: found,
	);
}

/**
 * The session's names over `scope`. Besides what `scope` holds it claims each name a statement
 * assigns, so an undeclared assignment binds there instead of creating or replacing a global.
 */
function sessionBindings(scope: Record<string, unknown>) {
	const assigned = new Set<string>();

	Object.defineProperty(scope, PEEK, { value: peek });

	const names = new Proxy(scope, {
		has: (target, key) => Reflect.has(target, key) || assigned.has(String(key)),
		get(target, key) {
			// What no statement claimed reads as on any object: a result that is the scope itself
			// is awaited, which asks it for `then`.
			if (Reflect.has(target, key) || typeof key !== 'string' || !assigned.has(key)) {
				return Reflect.get(target, key);
			}

			// Claimed and not yet assigned: read what the name means outside the session.
			if (key in globalThis) {
				return Reflect.get(globalThis, key);
			}

			throw new ReferenceError(`${key} is not defined`);
		},
	});

	return {
		names,
		/** `code` as it runs in the session, the names it may assign claimed. */
		prepare(code: string): string {
			for (const name of assignedNames(code)) {
				assigned.add(name);
			}

			return peekTypeof(code);
		},
	};
}

type Bindings = ReturnType<typeof sessionBindings>;

/**
 * Run a statement with `scope` holding the session's names. Declarations are kept on `scope`, so
 * nothing is added to or replaced on `globalThis`. The result is boxed: a thenable value, such
 * as a query, runs only when the caller awaits it.
 */
async function evaluate(
	source: string,
	{ names: scope, prepare }: Bindings,
	filename: string,
): Promise<{ value?: unknown }> {
	const lines = transpile(source).split('\n');

	// The prompt's parser lifts every declared name into leading `var` lines.
	for (
		let match = /^var (.+);$/.exec(lines[0] ?? '');
		match;
		match = /^var (.+);$/.exec(lines[0] ?? '')
	) {
		for (const name of (match[1] ?? '').split(', ')) {
			if (!Object.hasOwn(scope, name)) {
				scope[name] = undefined;
			}
		}

		lines.shift();
	}

	const body = prepare(lines.join('\n').trim());

	const run: unknown = vm.runInThisContext(
		`(function ($$scope) { with ($$scope) { return ${body}\n} })`,
		{
			filename,
			// Without a loader, `import()` in evaluated code is refused.
			importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
		},
	);

	const result: unknown = typeof run === 'function' && (await Reflect.apply(run, scope, [scope]));

	return typeof result === 'object' && result !== null
		? { value: Reflect.get(result, 'value') }
		: {};
}

export type { Statement };
export { evaluate, isIncomplete, sessionBindings, splitStatements };
