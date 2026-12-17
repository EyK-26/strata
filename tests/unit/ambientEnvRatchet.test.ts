import { describe, expect, test } from 'bun:test';

import {
	ambientDefaultHelpers,
	checkAmbientEnvRatchet,
	countAmbientEnvReads,
	countSources,
} from '../../scripts/check-ambient-env.ts';

describe('ambient environment ratchet', () => {
	test('counts process.env reads in every form, but not comments, strings or other objects', () => {
		expect(
			countAmbientEnvReads(
				[
					'const a = process.env.A;',
					"const b = process['env'];",
					'const { C } = process.env;',
					'// process.env.D',
					"const e = 'process.env.E';",
					'const f = other.env.F;',
					'const g = process.argv;',
				].join('\n'),
			),
		).toBe(3);
	});

	test('counts the other spellings of the live environment', () => {
		expect(
			countAmbientEnvReads(
				[
					'const a = Bun.env.A;',
					'const b = globalThis.process.env.B;',
					'const c = (process as NodeJS.Process).env.C;',
					'const d = process!.env;',
					'const { env } = process;',
					'const { argv } = process;',
					'const e = Bun.argv;',
					'const f = import.meta.env.F;',
					'const g = import.meta.dir;',
					// A cast around the read is still one read.
					'const h = (process.env as A) as B;',
				].join('\n'),
			),
		).toBe(7);
	});

	test('counts the environment read through a copy of the process object', () => {
		const reads = [
			'const a = { ...process }.env;',
			"const b = ({ ...process })['env'].B;",
			'const c = Object.assign({}, process).env;',
			'const d = Object.assign({}, globalThis.process, { argv: [] }).env;',
			'const copy = { ...globalThis }; const e = copy.process.env;',
			'const twice = { ...{ ...process } }; const f = twice.env;',
			'const { env } = { ...process };',
			"const g = Reflect.get({ ...process }, 'env');",
			"const h = Object.getOwnPropertyDescriptor(Object.assign({}, process), 'env');",
		];

		for (const read of reads) {
			expect(countAmbientEnvReads(read), read).toBe(1);
		}

		expect(countAmbientEnvReads(reads.join('\n'))).toBe(reads.length);

		// The default export of the process module is the same object.
		expect(
			countAmbientEnvReads(
				[
					"import proc from 'node:process';",
					'const a = ({ ...proc }).env;',
					'const b = Object.assign({}, proc).env.B;',
				].join('\n'),
			),
		).toBe(2);
		expect(
			countSources(
				new Map([
					['src/core/a.ts', "export { default as proc } from 'node:process';"],
					['src/core/b.ts', "import { proc } from './a';\nconst b = { ...proc }.env;"],
				]),
			),
		).toEqual([['src/core/b.ts', 1]]);
	});

	test('a copy whose later entry replaces env, or an env copied into a field, is not counted twice', () => {
		expect(
			countAmbientEnvReads(
				[
					'const a = { ...process, env: {} }.env;',
					'const b = Object.assign({}, process, { env: {} }).env;',
					'const c = { ...other }.env;',
					'const d = Object.assign({}, other).env;',
					'const e = { ...process }.argv;',
					'const f = { ...Object }.env;',
				].join('\n'),
			),
		).toBe(0);
		// The read is process.env itself; the field holding it is not a second read.
		expect(countAmbientEnvReads('const config = { env: process.env }; const a = config.env;')).toBe(
			1,
		);
		expect(countAmbientEnvReads('const a = { ...process.env }.A;')).toBe(1);
	});

	test('finds helpers whose parameter defaults to process.env, declared either way', () => {
		const helpers = ambientDefaultHelpers(
			[
				'export function a(env = process.env) {}',
				'const b = (key: string, env: Env = process.env) => key;',
				'const c = function (x = 1, y = 2, env = process.env) {};',
				'function d(env = {}) {}',
			].join('\n'),
		);

		expect([...helpers]).toEqual([
			['a', 0],
			['b', 1],
			['c', 2],
		]);
	});

	test('counts calls that leave the environment argument out, not calls that pass it', () => {
		const helpers = new Map([
			['isProductionEnv', 0],
			['requireConfiguredSecret', 2],
		]);

		expect(
			countAmbientEnvReads(
				[
					'isProductionEnv();',
					'isProductionEnv(env);',
					"requireConfiguredSecret(['K'], 'kind');",
					"requireConfiguredSecret(['K'], 'kind', env);",
					"requireConfiguredSecret(['K'], 'kind', undefined);",
					'isProductionEnv(void 0);',
					"requireConfiguredSecret(undefined, 'kind', env);",
					'requireConfiguredSecret(...args);',
					'other.isProductionEnv();',
				].join('\n'),
				'source.ts',
				helpers,
			),
		).toBe(4);
	});

	test('sees through casts in defaults and arguments, and counts the cast default once', () => {
		const source = [
			'type Env = Record<string, string | undefined>;',
			'function readSettings(env = process.env as Env) {}',
			'const readOther = (env = (process.env satisfies Env)!) => env;',
			'readSettings();',
			'readSettings(undefined as undefined);',
			'readSettings((undefined)!);',
			"readSettings('undefined');",
			'readSettings("undefined" as never);',
			'readOther(void 0 as undefined);',
		].join('\n');

		expect([...ambientDefaultHelpers(source)]).toEqual([
			['readSettings', 0],
			['readOther', 0],
		]);
		// Two defaults, then three calls that leave readSettings' default in place and one for readOther.
		expect(countAmbientEnvReads(source)).toBe(6);
	});

	test('counts a helper declared in one file and called in another, also when renamed', () => {
		expect(
			countSources(
				new Map([
					['src/a.ts', 'export function read(env = process.env) {}'],
					[
						'src/b.ts',
						"import { read as readSettings } from './a';\nimport { other as read2 } from './c';\nreadSettings();\nreadSettings(undefined);\nreadSettings({});\nread2();",
					],
					['src/c.ts', 'export const other = () => 1;'],
				]),
			),
		).toEqual([
			['src/a.ts', 1],
			['src/b.ts', 2],
		]);
	});

	test('a file counts its own helpers when none are given', () => {
		expect(countAmbientEnvReads('function a(env = process.env) {}\na();\na({});')).toBe(2);
	});

	test('passes only when the count equals the limit', () => {
		expect(checkAmbientEnvRatchet(5, 5)).toEqual([]);
		expect(checkAmbientEnvRatchet(6, 5)[0]).toContain(
			'Found 6 ambient environment reads in src/core and src/bootstrap (limit 5)',
		);
		expect(checkAmbientEnvRatchet(4, 5)[0]).toContain(
			'Lower AMBIENT_ENV_LIMIT in scripts/check-ambient-env.ts to 4.',
		);
	});
});

test('constructor defaults follow imported helpers and default parameters through wrappers', () => {
	expect(
		countSources(
			new Map([
				['keys.ts', 'export function keys(env=process.env){return env.KEY;}'],
				[
					'queue.ts',
					`import {keys as namespace} from './keys';
function build(value=namespace()){return value;}
export class Worker { constructor(private value=build()) {} }`,
				],
				[
					'app.ts',
					`import {Worker as Client} from './queue';
new Client();new Client(undefined);new Client('pinned');`,
				],
			]),
		),
	).toEqual([
		['keys.ts', 1],
		['queue.ts', 2],
		['app.ts', 2],
	]);
});

test('omitted environment defaults in patterns, class expressions, static methods and super calls', () => {
	const source = `
		const E = process.env;
		function configure({ env = E } = {}) {}
		configure();
		configure({ env: pinned });
		const Client = class {
			constructor(env = process.env) {}
			static open(env = process.env) {}
		};
		new Client();
		new Client(pinned);
		Client.open();
		Client.open(pinned);
		class Child extends Client { constructor() { super(); } }
		class Fixed extends Client { constructor() { super(pinned); } }
	`;

	expect(countAmbientEnvReads(source)).toBe(7);
	expect(countAmbientEnvReads('function f({env = process.env} = {}) {} f();')).toBe(2);
	expect(countAmbientEnvReads('const E = process.env; function f(env = E) {} f();')).toBe(2);
});

test.each([
	['nested global destructuring', 'const { process: { env } } = globalThis;', 1],
	['static template access', 'const environment = process[`env`];', 1],
	['process alias', 'const p = process; const environment = p.env;', 1],
	['reflective access', "const environment = Reflect.get(process, 'env');", 1],
	['late environment alias', 'function f(env = E) {} const E = process.env; f();', 2],
	[
		'rebound helper',
		'function f(env = process.env) {} let alias = () => {}; alias = f; alias();',
		2,
	],
	['helper rebound away', 'let f = (env = process.env) => {}; f = () => {}; f();', 1],
	[
		'shadowed alias',
		'const E = process.env; function outer(E: object) { function f(env = E) {} f(); }',
		1,
	],
	['shadowed helper', 'function f(env = process.env) {} function outer(f: () => void) { f(); }', 1],
	[
		'class receivers',
		'class Parent { static load(env = process.env) {} static call() { this.load(); } } class Child extends Parent { static call() { super.load(); this.load(); } } Child.load();',
		5,
	],
	[
		'member expression base',
		'const registry = { Parent: class { constructor(env = process.env) {} } }; class Child extends registry.Parent { constructor() { super(); } }',
		2,
	],
	['object method', 'const registry = { load(env = process.env) {} }; registry.load();', 2],
])('counts %s according to its binding', (_name, source, expected) => {
	expect(countAmbientEnvReads(source)).toBe(expected);
});

test('follows renamed re-exports and namespace members from their own module', () => {
	expect(
		countSources(
			new Map([
				['src/file.ts', 'export function load(env = process.env) {}'],
				['src/reexport.ts', 'export { load as make } from "./file.ts";'],
				[
					'src/b.ts',
					'import { make } from "./reexport.js"; import * as ns from "./reexport"; import * as unrelated from "./other"; make(); ns.make(); unrelated.make();',
				],
				['src/other.ts', 'export const make = () => {};'],
			]),
		),
	).toEqual([
		['src/file.ts', 1],
		['src/b.ts', 2],
	]);
});

test.each([
	['default import of node:process', "import proc from 'node:process'; const a = proc.env.A;", 1],
	['process-named default import', "import process from 'node:process'; process.env.A;", 1],
	['bare process module', "import proc from 'process'; proc.env.A;", 1],
	['named env import', "import { env } from 'node:process'; const a = env.A;", 1],
	['renamed env import', "import { env as e } from 'node:process'; e.A;", 1],
	['named default import', "import { default as p } from 'node:process'; p.env.A;", 1],
	['namespace import', "import * as p from 'node:process'; p.env.A; p.default.env.B;", 2],
	['namespace destructuring', "import * as p from 'node:process'; const { env } = p;", 1],
	['other process exports', "import { cwd, argv } from 'node:process'; cwd(); argv[0];", 0],
	['require member', "const a = require('node:process').env.A;", 1],
	['require destructuring', "const { env } = require('process');", 1],
	['required alias', "const p = require('node:process'); p.env.A;", 1],
	[
		'shadowed require',
		"function f(require: (s: string) => any) { return require('process').env; }",
		0,
	],
	['dynamic import', "const { env } = await import('node:process');", 1],
	['dynamic import default', "const m = await import('node:process'); m.default.env.A;", 1],
	['comma expression', 'const a = (0, process).env.A;', 1],
	['property descriptor', "const d = Object.getOwnPropertyDescriptor(process, 'env');", 1],
	[
		'reflective descriptor',
		"const d = Reflect.getOwnPropertyDescriptor(globalThis.process, 'env');",
		1,
	],
	[
		'other descriptors',
		"Object.getOwnPropertyDescriptor(process, 'argv'); Object.getOwnPropertyDescriptor(o, 'env');",
		0,
	],
	['re-exported env', "export { env } from 'node:process';", 1],
	['unrelated modules', "import a from './process'; import b from 'node:os'; a.env; b.env;", 0],
])('counts the process module like the global process: %s', (_name, source, expected) => {
	expect(countAmbientEnvReads(source)).toBe(expected);
});

test('follows the process module through re-exports into other files', () => {
	expect(
		countSources(
			new Map([
				[
					'src/a.ts',
					"export { default as proc, env } from 'node:process'; export * as pm from 'node:process';",
				],
				['src/b.ts', "import { proc, pm } from './a'; proc.env.A; pm.env.B;"],
				['src/c.ts', "export * from 'node:process';"],
				['src/d.ts', "import * as c from './c'; c.default.env.X; c.cwd();"],
			]),
		),
	).toEqual([
		['src/a.ts', 1],
		['src/b.ts', 2],
		['src/c.ts', 1],
		['src/d.ts', 1],
	]);
});
