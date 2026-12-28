import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { SQL } from 'bun';

import { run as runTinker } from '#cli/commands/tinker';
import { defineModel, field } from '#core/database/modelAuthoring';

import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { commandInput } from '../../helpers/commandLine';
import { type DefinedApplication, defineTestApplication } from '../../helpers/definedApplication';
import { writeFakeApplication } from '../../helpers/fakeApplication';
import { createGeneratedCliApp } from '../../helpers/generatedCliApp';

class Widget extends defineModel({
	table: 'widgets',
	fields: { id: field.number(), name: field.string() },
}) {
	static $fillable = ['name'] as const;
}

/** A model whose name is also a global: the session reaches it through `models` only. */
class File extends defineModel({ table: 'widgets', fields: { id: field.number() } }) {}

/** A bare definition has no class name of its own. */
const bare = defineModel({ table: 'widgets', fields: { id: field.number() } });

/** A class that takes the name the bare definition would get. */
class Widgets extends defineModel({ table: 'widgets', fields: { id: field.number() } }) {}

describe('a session in process', () => {
	let defined: DefinedApplication;

	let entry: string;

	let booted: { app: unknown; environment: unknown; disposed: number };

	beforeAll(async () => {
		defined = await defineTestApplication(
			{
				register: { models: [Widget, File, Widgets, bare] },
			},
			'tinker',
		);
		const sql = new SQL({ ...postgresUrlOptions(defined.database.url), max: 1 });

		try {
			await sql.unsafe(
				'CREATE TABLE widgets (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL)',
			);
		} finally {
			await sql.close();
		}

		booted = { app: defined.app, environment: defined.environment, disposed: 0 };
		Reflect.set(globalThis, 'tinkerApplication', booted);
		await writeFile(
			join(defined.root, 'app.ts'),
			`const session = Reflect.get(globalThis, "tinkerApplication");
export const boot = async (options) => {
	const booted = await session.app.boot({ ...options, environment: session.environment });
	const dispose = async () => {
		session.disposed++;
		await booted.context.dispose();
	};
	const application = {
		stop: async () => {
			await dispose();

			return { successful: true, snapshot: { errors: [] } };
		},
	};

	return { ...booted, application, context: { container: booted.context.container, dispose } };
};
`,
		);
		entry = await writeFakeApplication(defined.root, 'app.ts');
	});

	afterAll(async () => {
		Reflect.deleteProperty(globalThis, 'tinkerApplication');
		await defined.cleanup();
	});

	/** Run a session on piped input or `--execute`, capturing both streams and the exit code. */
	async function session(stdin: string, args: string[] = []) {
		const input = new PassThrough();

		const output = new PassThrough();

		let stdout = '';

		let stderr = '';

		output.on('data', (chunk) => {
			stdout += chunk;
		});
		const write = process.stderr.write;

		const previous = process.exitCode;

		process.stderr.write = ((chunk: string) => {
			stderr += chunk;

			return true;
		}) as typeof write;
		try {
			process.exitCode = 0;
			input.end(stdin);
			await runTinker(
				{ root: defined.root, application: entry },
				commandInput('tinker', args, { APP_ENV: 'test' }),
				{ input, output },
			);

			return { stdout, stderr, code: process.exitCode };
		} finally {
			process.stderr.write = write;
			process.exitCode = previous ?? 0;
		}
	}

	test('piped statements run one after another with models and object filters', async () => {
		const result = await session(`
const added = await Widget.create({ name: "lamp" })
await Widget.create({ name: "desk" })
// Comments and continuation lines belong to their statement.
await Widget.query()
	.where({ id: added.id })
	.first()
await Widget.query().count()
await withDatabase(() => Widget.query().get())
await withDatabase(async () => ({ found: await Widget.find(added.id), at: new Date(0) }))
Widget.query().count()
.exit
await Widget.create({ name: "never" })
`);

		expect(result.code).toBe(0);
		expect(result.stderr).toBe('');
		expect(result.stdout).toBe(
			[
				"{ id: 2, name: 'desk' }",
				"{ id: 1, name: 'lamp' }",
				'2',
				"[ { id: 1, name: 'lamp' }, { id: 2, name: 'desk' } ]",
				"{ found: { id: 1, name: 'lamp' }, at: 1970-01-01T00:00:00.000Z }",
				'2',
				'',
			].join('\n'),
		);
		expect((await session('', ['--execute', 'await Widget.query().count()'])).stdout).toBe('2\n');
	});

	test('--execute takes a whole program and keeps the application realm', async () => {
		const result = await session('', [
			'--execute',
			`import { join } from "node:path"
const where: { name: string } = { name: \`
lamp\`.trim() };
Object.getPrototypeOf(where) === Object.prototype && join("a", "b");
/* a comment
   over two lines */
(await Widget.query().where(where).first())
help()`,
		]);

		expect(result).toMatchObject({ code: 0, stderr: '' });
		expect(result.stdout).toContain("name: 'lamp'");
		expect(result.stdout).toContain('Models: Widget, Widgets, Widgets_2\n');
	});

	test('a failure prints its causes, sets the exit code and stops the script', async () => {
		const failed = await session(
			'await withDatabase(db => db.execute({ text: "select nope", params: [] }))\nawait Widget.create({ name: "never" })\n',
		);

		expect(failed.code).toBe(1);
		expect(failed.stderr).toBe(
			'PersistenceError: Database operation failed.\nCaused by: PostgresError: column "nope" does not exist\n',
		);
		expect((await session('throw "text"')).stderr).toBe("Thrown: 'text'\n");
		expect((await session('const a = )')).stderr).toContain('SyntaxError: 1:11 Unexpected )');
		expect((await session('function broken() {\n')).stderr).toContain('Unexpected end of file');
		expect((await session('"open')).stderr).toContain('Unterminated string literal');
		await expect(session('await Widget.query().count()')).resolves.toMatchObject({
			stdout: '2\n',
		});
	});

	test('the session adds and replaces nothing on globalThis', async () => {
		const original = globalThis.File;

		const before = Object.keys(globalThis);

		const result = await session(`
File === Widget
models.File === Widget
const URL = 1
function kept() { return Widget.query().count() }
await kept()
new File([], "a").name
help()
`);

		expect(result).toMatchObject({ code: 0, stderr: '' });
		expect(result.stdout).toStartWith("false\nfalse\n2\n'a'\n");
		expect(result.stdout).toContain('Models: Widget, Widgets, Widgets_2\n');
		expect(result.stdout).toContain('Only through models, the name being taken: models.File\n');
		expect(globalThis.File).toBe(original);
		expect(typeof globalThis.URL).toBe('function');
		expect(Object.keys(globalThis)).toEqual(before);
	});

	test('models without a name of their own are named after their table', async () => {
		const result = await session('help()\nawait models.Widgets_2.query().count()');

		expect(result).toMatchObject({ code: 0, stderr: '' });
		expect(result.stdout).toContain(
			'Named after their table, having no class name: Widgets_2 (widgets)\n',
		);
		expect(result.stdout).toEndWith('2\n');
	});

	test('a program is split into statements by the parser, not by lines', async () => {
		const programs: [string, string][] = [
			['const total = 1\n  + 2\ntotal', '3\n'],
			['if (false) {\n  1\n}\nelse {\n  2\n}\n"after"', "'after'\n"],
			[
				'await Widget.query()\n  // only one\n  .where({ name: "lamp" })\n  /* and\n  counted */\n  .count()',
				'1\n',
			],
			['const s = "a; b"', ''],
			['s; const t = [1, 2]; t.length', "'a; b'\n2\n"],
			['function f() { return 1 } f()', '1\n'],
			['{ a: 1, b: 2 }', '{ a: 1, b: 2 }\n'],
			['type T = string', ''],
			['var unset', ''],
			['for (const i of [1]) { var last = i }\nlast', '1\n'],
		];

		for (const [program, printed] of programs) {
			// `s` is declared and read by one program each, so they share a session.
			const source = program.startsWith('s;') ? `const s = "a; b"\n${program}` : program;

			for (const result of [await session(source), await session('', ['--execute', source])]) {
				expect({ program, ...result }).toEqual({ program, stdout: printed, stderr: '', code: 0 });
			}
		}
	});

	test('a brace opens a block unless it reads as an object', async () => {
		for (const [program, printed] of [
			['{ let q = 1; q + 1 }\n"after"', "'after'\n"],
			['{ let q = 1\n}\ntypeof q', "'undefined'\n"],
			['{ a: 1 }\n"after"', "{ a: 1 }\n'after'\n"],
		] as const) {
			for (const result of [await session(program), await session('', ['--execute', program])]) {
				expect({ program, ...result }).toEqual({ program, stdout: printed, stderr: '', code: 0 });
			}
		}
	});

	test('a program calls its functions above their declarations', async () => {
		const program = 'const n = 2\nawait twice(n)\nasync function twice(x) { return x * 2 }';

		for (const result of [await session(program), await session('', ['--execute', program])]) {
			expect(result).toEqual({ stdout: '4\n', stderr: '', code: 0 });
		}
	});

	test('an undeclared assignment lasts for the session and reaches no global', async () => {
		const before = Object.keys(globalThis);

		const result = await session('x = 5\nfunction bump() { x++ }\nbump()\nx');

		expect(result).toEqual({ stdout: '5\n6\n', stderr: '', code: 0 });
		expect(Object.keys(globalThis)).toEqual(before);
		expect((await session('x')).stderr).toBe('ReferenceError: x is not defined\n');
	});

	test('a declared query is not run, and an expression is awaited', async () => {
		const result = await session(`
let ran = 0
const lazy = { then(done) { ran++; done("value") } }
const query = Widget.query()
ran
lazy
ran
`);

		expect(result).toMatchObject({ code: 0, stderr: '', stdout: "0\n'value'\n1\n" });
	});

	test('syntax errors name each place, and nothing runs', async () => {
		const result = await session(
			'await Widget.create({ name: "never" })\nconst a = 1 2 3; let let = 5',
		);

		expect(result.code).toBe(1);
		expect(result.stderr).toStartWith('SyntaxError: 2:13 Expected ";" but found "2"\n2:22 ');
		expect(result.stderr).not.toContain('AggregateError');
		expect(result.stderr).not.toContain('BuildMessage');
		expect((await session('yield 1')).stderr).toStartWith('SyntaxError: 1:1 ');
		expect((await session('await Widget.query().count()')).stdout).toBe('2\n');
	});

	test('a value or error that cannot be read neither fails nor ends the session', async () => {
		const result = await session(`
({ get x() { throw new Error("getter") } })
new Proxy({}, { getPrototypeOf() { throw new Error("trap") } })
"next"
`);

		expect(result).toMatchObject({ code: 0, stderr: '' });
		expect(result.stdout).toContain('[Getter]');
		expect(result.stdout).toEndWith("'next'\n");

		const thrown = await session(
			'const e = new Error("outer"); Object.defineProperty(e, "cause", { get() { throw e } }); throw e',
		);

		expect(thrown.stderr).toBe('Error: outer\n');
		const opaque = await session(
			'new (class { [Symbol.for("nodejs.util.inspect.custom")]() { throw new Error("inspect") } })()\n"next"',
		);

		expect(opaque).toMatchObject({ code: 0, stdout: "[value could not be printed]\n'next'\n" });
	});

	test('the prompt survives errors, takes several lines and leaves on .exit', async () => {
		const input = Object.assign(new PassThrough(), { isTTY: true });

		const output = new PassThrough();

		let transcript = '';

		const lines = [
			'await Widget.query()',
			'throw new Error("outer", { cause: new Error("inner") })',
			'[1,',
			'2]',
			'discarded = [',
			'\x03',
			'const x = )',
			'typeof discarded',
			'.exit',
		];

		output.on('data', (chunk) => {
			transcript += chunk;

			if (/(strata>|\.\.\.) $/.test(Bun.stripANSI(String(chunk)))) {
				const line = lines.shift();

				if (line !== undefined) {
					setImmediate(() => input.write(line === '\x03' ? line : `${line}\n`));
				}
			}
		});
		await runTinker({ root: defined.root, application: entry }, commandInput('tinker'), {
			input,
			output,
		});
		expect(lines).toEqual([]);
		expect(transcript).toContain('Strata tinker. help() lists what is in scope; .exit quits.');
		expect(transcript).toContain('Error: outer');
		expect(transcript).toContain('Caused by: Error: inner');
		expect(transcript).toContain('... ');
		expect(transcript).toContain('[ \x1b[33m1\x1b[39m, \x1b[33m2\x1b[39m ]');
		expect(transcript).toContain("'undefined'");
	});

	/**
	 * Drive the prompt: each step is typed when the prompt asks for a line, and a running
	 * statement calls `running()` to type the next one while it is pending.
	 */
	async function prompt(steps: string[]) {
		const input = Object.assign(new PassThrough(), { isTTY: true });

		const output = new PassThrough();

		let transcript = '';

		let exits = 0;

		const disposed = booted.disposed;

		const type = () => {
			const step = steps.shift();

			if (step === 'EOF') {
				input.end();
			} else if (step !== undefined) {
				input.write(step);
			}
		};

		output.on('data', (chunk) => {
			transcript += chunk;

			if (/(strata>|\.\.\.) $/.test(Bun.stripANSI(String(chunk)))) {
				setImmediate(type);
			}
		});
		Reflect.set(globalThis, 'running', () => setImmediate(type));
		try {
			await runTinker({ root: defined.root, application: entry }, commandInput('tinker'), {
				input,
				output,
				exit: () => exits++,
			});
		} finally {
			Reflect.deleteProperty(globalThis, 'running');
		}

		return { transcript: Bun.stripANSI(transcript), disposed: booted.disposed - disposed, exits };
	}

	const PENDING = 'await new Promise(() => running())\n';

	test.each([
		['.exit', ['.exit\n']],
		['Ctrl-D', ['\x04']],
		['the end of input', ['EOF']],
		['.exit after an error', ['throw new Error("x")\n', '.exit\n']],
	])('%s leaves the prompt and disposes the application', async (_name, steps) => {
		const result = await prompt([...steps]);

		expect(result).toMatchObject({ disposed: 1, exits: 0 });
	});

	test('a finished or failed program disposes the application', async () => {
		for (const source of ['1', 'throw 1', 'const a =']) {
			const disposed = booted.disposed;

			await session(source);
			expect(booted.disposed - disposed).toBe(1);
		}
	});

	test('Ctrl-C interrupts a running statement, and the session goes on', async () => {
		const result = await prompt([PENDING, '\x03', '1 + 1\n', '.exit\n']);

		expect(result.transcript).toContain('Interrupted\n');
		expect(result.transcript).toContain('\n2\n');
		expect(result).toMatchObject({ disposed: 1, exits: 1 });
	});

	test('Ctrl-C interrupts work inside a workspace', async () => {
		const result = await prompt([
			"await withWorkspace('1', () => new Promise(() => running()))\n",
			'\x03',
			'.exit\n',
		]);

		expect(result.transcript).toContain('Interrupted\n');
		expect(result.disposed).toBe(1);
	});

	test('Ctrl-C cancels a workspace query still waiting for a connection', async () => {
		const open = Promise.withResolvers<void>();

		const full = Promise.withResolvers<void>();

		let inside = 0;

		const gate = {
			full: full.promise,
			open: open.resolve,
			enter: () => {
				if (++inside === 2) {
					full.resolve();
				}

				return open.promise;
			},
		};

		Reflect.set(globalThis, 'gate', gate);
		try {
			const result = await prompt([
				// Two transactions hold the whole pool until the gate opens.
				'const held = [1, 2].map(() => withDatabase((db) => db.transaction(gate.enter))); await gate.full\n',
				// One statement, so the signal that Ctrl-C aborts is the invocation's.
				"await (running(), withWorkspace('1', () => { gate.ran = true }))\n",
				'\x03',
				'gate.open(); await Promise.all(held)\n',
				// Queued behind the abandoned statement, had it kept its place.
				"await withWorkspace('1', () => String(gate.ran))\n",
				'.exit\n',
			]);

			expect(result.transcript).toContain('Interrupted\n');
			expect(result.transcript).toContain("\n'undefined'\n");
		} finally {
			Reflect.deleteProperty(globalThis, 'gate');
		}
	});

	test('Ctrl-C releases the database scope of a statement inside withDatabase', async () => {
		const result = await prompt([
			'await withDatabase(() => new Promise(() => running()))\n',
			'\x03',
			'await Widget.query().count()\n',
			'.exit\n',
		]);

		expect(result.transcript).toContain('Interrupted\n');
		expect(result.transcript).toContain('\n2\n');
		expect(result.disposed).toBe(1);
	});

	test('Ctrl-D while a statement runs abandons it and leaves', async () => {
		const result = await prompt([PENDING, '\x04']);

		expect(result.transcript).toContain('Interrupted\n');
		expect(result).toMatchObject({ disposed: 1, exits: 1 });
	});

	test('pasted lines that continue a statement join it, comments included', async () => {
		const result = await prompt([
			'await Widget.query()\n  // by name\n  .where({ name: "desk" })\n  .count()\nif (false) { 1 }\nelse { "other" }\n',
			'.exit\n',
		]);

		expect(result.transcript).not.toContain('Error');
		expect(result.transcript).toContain('\n1\n');
	});
});

test('strata tinker runs piped input and --execute in a generated application', async () => {
	const app = await createGeneratedCliApp();

	try {
		expect((await app.strata(['make:model', 'Project', '-m'])).code).toBe(0);
		const migrated = await app.strata(['migrate']);

		expect(migrated).toMatchObject({ code: 0 });
		const piped = await app.strata(['tinker'], {
			stdin: [
				'await withWorkspace(1, () => Project.create({ name: "first" }))',
				'await withWorkspace(1, () => Project.query().where({ id: 1 }).first())',
				'await withWorkspace(1, () => Project.query().count())',
				'await User.query().count()',
				'',
			].join('\n'),
		});

		expect(piped).toMatchObject({ code: 0, stderr: '' });
		expect(piped.stdout.match(/name: 'first'/g)).toHaveLength(2);
		expect(piped.stdout).toEndWith('1\n0\n');

		const late = await app.strata([
			'tinker',
			'--execute',
			'setTimeout(() => { throw new Error("late") }, 0); await Bun.sleep(20); "not reached"',
		]);

		expect(late.code).toBe(1);
		expect(late.stderr).toBe('Error: late\n');
		expect(late.stdout).not.toContain('not reached');

		const failed = await app.strata([
			'tinker',
			'--execute',
			'await Project.create({ name: "no" })',
		]);

		expect(failed.code).toBe(1);
		expect(failed.stderr).toContain('new row violates row-level security policy');
		const refused = await app.strata(['tinker', '--execute', '1'], {
			env: { APP_ENV: 'production' },
		});

		expect(refused.code).toBe(1);
		expect(refused.stderr).toContain('tinker is disabled');
	} finally {
		await app.close();
	}
});
