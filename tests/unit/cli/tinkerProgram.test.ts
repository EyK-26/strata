import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import {
	evaluate,
	isIncomplete,
	sessionBindings,
	splitStatements,
} from '../../../packages/strata-cli/src/commands/tinkerProgram';

describe('splitting a program', () => {
	const transform = spyOn(Bun.Transpiler.prototype, 'transformSync');

	afterEach(() => transform.mockClear());

	/** The characters handed to the parser while splitting `program`. */
	function parsed(program: string): number {
		transform.mockClear();
		splitStatements(program);

		return transform.mock.calls.reduce((total, [code]) => total + String(code).length, 0);
	}

	test('parses a few thousand statements a constant number of times over', () => {
		const lines = Array.from({ length: 1000 }, (_, index) =>
			[
				`const v${index} = ${index};`,
				`if (v${index}) { v${index} }`,
				`f(v${index}, {`,
				`  at: ${index},`,
				'})',
			].join('\n'),
		);

		const program = lines.join('\n');

		expect(splitStatements(program)).toHaveLength(3000);
		// The whole twice and each statement once or twice; re-parsing the rest would be thousands.
		expect(parsed(program)).toBeLessThan(program.length * 8);
	});

	test('reports a parser failure that names no place', () => {
		transform.mockImplementationOnce(() => {
			throw new Error('parser gave up');
		});

		expect(() => splitStatements('1')).toThrow(new SyntaxError('parser gave up'));
	});

	test.each([
		['if (a) x()\nelse y()', 1],
		['if (a) {}\nelse {}\nb', 2],
		['do x(); while (a)\nb', 2],
		['a\n  .b()\n(1)\n[0]', 1],
		["'first'\nb\n'last'", 3],
		['enum E { A }\nE.A\nE.A + 1', 3],
		['class K {}\nk', 2],
		['const o = {\n  a: 1, // {\n}\no', 2],
		['{ let q = 1; q }', 1],
		['{ a: 1 }\nfoo', 2],
		['{ a: 1, b: 2 }', 1],
	])('%j', (program, count) => {
		expect(splitStatements(program)).toHaveLength(count);
	});

	// What the parser prints differently alone and among others costs no later statement.
	test.each([
		['decorators', '@dec class Z {}\nZ\n@dec\nclass Y { @dec m() {} @dec x = 1 }\nY', 4],
		['a decorator after other code', 'a()\n@dec class Z {}\nb()\nc()', 4],
		['arrow fields', 'class K { f = () => { a; }; static g = async () => 2 }\nk\nk', 3],
		['using as a name', 'using = 1\nusing\nusing(2)\nusing[0]', 4],
		['using in a block', '{ using r = f() }\nb\nc', 3],
		['numeric separators', 'const n = 1_000_000\nn\n0x1_f === 31\nn', 4],
		['comments', '// a;\na // b; }\n/* c; */ b\n//! d\nc /* e\n */\nd\n// f', 5],
		['an enum read later', 'enum E { A }\nenum F { B = E.A }\nF.B\nF', 4],
		['a block before an operand', 'if (a) {}\n(b)\nfunction f() {}\n[0]\n+1', 4],
		['operators on a new line', 'a\n+ 1\nb\n/ 2\nc\n`t`\nd\n++e', 5],
		['a type assertion', 'x = {} as const\ny = {} satisfies T\nas', 3],
	])('splits around %s', (_, program, count) => {
		expect(splitStatements(program)).toHaveLength(count);
	});

	test('a helper import does not hide what a statement is', () => {
		expect(
			splitStatements('{ using r = f() }\n@dec class Z {}').map(({ expression }) => expression),
		).toEqual([true, false]);
	});

	test.each([
		'using r = f()',
		'const a = 1\nawait using r = f()\nr',
		'// held\nusing /* by */ r = f();',
		'using a = f(), b = g()',
	])('refuses a top-level using: %j', (program) => {
		expect(() => splitStatements(program)).toThrow('A top-level "using" is not supported');
	});

	test('takes a using in a case of a switch, which is not top-level', () => {
		expect(
			splitStatements(
				'switch (a) { case 1: using r = f(); break }\nswitch (b) { default: await using r = f() }',
			),
		).toHaveLength(2);
	});

	test('keeps a using that has a block of its own', () => {
		expect(
			splitStatements('{ using r = f(); r }\nfor (using r of rs) {}\nif (a) { using r = f() }'),
		).toHaveLength(3);
	});

	test('marks what has a result to print, and function declarations', () => {
		expect(
			splitStatements('class K {}\nasync function f() {}\nf()\nconst a = 1').map(
				({ expression, hoisted }) => [expression, hoisted],
			),
		).toEqual([
			[false, false],
			[false, true],
			[true, false],
			[false, false],
		]);
	});
});

describe('input starting with a brace', () => {
	test('is a block where it cannot be an object', () => {
		expect(isIncomplete('{ let q = 1; q }')).toBe(false);
		expect(isIncomplete('{\n  let q = 1')).toBe(true);
		expect(isIncomplete('{ a: 1,')).toBe(true);
	});

	test.each([
		['{ let q = ) }', '1:11 Unexpected )'],
		['{ a: 1, b: }', '1:13 Unexpected }'],
		['{\n  let q = ) }', '2:11 Unexpected )'],
	])('reports where %j goes wrong', (source, message) => {
		expect(() => splitStatements(source)).toThrow(message);
	});
});

describe('session bindings', () => {
	async function run(statements: string[]) {
		const bindings = sessionBindings(Object.create(null));

		const results: unknown[] = [];

		for (const statement of statements) {
			results.push(
				await evaluate(statement, bindings, 'tinker.ts').then(
					({ value }) => value,
					(error: unknown) => String(error),
				),
			);
		}

		return results;
	}

	test('every form of undeclared assignment stays in the session', async () => {
		const globals = Object.keys(globalThis);

		const url = globalThis.URL;

		const results = await run([
			'a = 1',
			'a += 1',
			'++b0',
			'[c, d] = [3, 4]',
			'({ e, f: g = 5 } = { e: 6 })',
			'for (h of [7]) {}',
			'function later() { i = 8 }',
			'later()',
			'URL = 9',
			'[a, c, d, e, g, h, i, URL]',
			'[k = 1] = []; k',
		]);

		expect(results[2]).toBe('ReferenceError: b0 is not defined');
		expect(results.at(-2)).toEqual([2, 3, 4, 6, 5, 7, 8, 9]);
		expect(results.at(-1)).toBe(1);
		expect(Object.keys(globalThis)).toEqual(globals);
		expect(globalThis.URL).toBe(url);
	});

	test('typeof of an undeclared name is undefined, however the session uses the name', async () => {
		const results = await run([
			'typeof later; const early = typeof later; later = 1; [early, typeof later]',
			'function probe() { return typeof unset }',
			'probe()',
			'unset = 2; probe()',
			"const text = 'typeof other'; other = 3; text",
			'typeof gone.member; gone = 1',
			'gone2; gone2 = 1',
			'const local = () => { const inner = 1; inner2 = typeof inner; return inner2 }; local()',
			'const bad = { get x() { throw new TypeError("kept") } }; with_ = 1; typeof bad.x',
		]);

		expect(results.slice(0, 1)).toEqual([['undefined', 'number']]);
		expect(results.slice(2)).toEqual([
			'undefined',
			'number',
			'typeof other',
			'ReferenceError: gone is not defined',
			'ReferenceError: gone2 is not defined',
			'number',
			'TypeError: kept',
		]);
	});

	test('typeof passes on what reading the name throws, when it is no ReferenceError', async () => {
		const scope = Object.create(null);

		Object.defineProperty(scope, 'broken', {
			get() {
				throw new TypeError('kept');
			},
		});

		await expect(evaluate('typeof broken', sessionBindings(scope), 'tinker.ts')).rejects.toThrow(
			'kept',
		);
	});

	test('a statement can result in the session scope itself', async () => {
		const results = await run(['a = 1', 'this', '(() => this)()']);

		expect(results.slice(1)).toEqual([{ a: 1 }, { a: 1 }]);
	});

	test('a bracket with no opener is no pattern', async () => {
		expect(await run(["'}}}} = 1'"])).toEqual(['}}}} = 1']);
	});

	test('a name read before its assignment means what it did', async () => {
		expect(
			await run([
				'const seen = typeof URL; URL = seen; URL',
				'missing; missing = 1',
				'typeof never',
				'const list = [0]; list[later] = 1',
			]),
		).toEqual([
			'function',
			'ReferenceError: missing is not defined',
			'undefined',
			'ReferenceError: later is not defined',
		]);
	});
});
