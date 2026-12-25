import { describe, expect, test } from 'bun:test';

import {
	classDefinitions,
	duplicatedClasses,
	duplicatedModules,
	instanceofTargets,
} from '../../scripts/verify-instanceof-identity.ts';

const file = (path: string, source: string) => ({ path, source });

describe('instanceof identity check', () => {
	test('collects the classes source code compares against', () => {
		expect([
			...instanceofTargets(
				'a instanceof BasicAuthGuard || b instanceof Error || c instanceof   Job',
			),
		]).toEqual(['BasicAuthGuard', 'Error', 'Job']);
		expect(instanceofTargets('value instanceof root.BasicAuthGuard').size).toBe(0);
	});

	test('includes exported error classes, which applications catch by class', () => {
		const source = [
			'class EnvValidationError extends Error {}',
			'export class QueueError extends TypeError {}',
			'class DeadlineError extends Error {}',
			'class Helper {}',
			'export { EnvValidationError, Helper };',
		].join('\n');

		expect([...instanceofTargets(source)].sort()).toEqual(['EnvValidationError', 'QueueError']);
	});

	test('a class defined once passes', () => {
		const files = [
			file('index.js', 'class BasicAuthGuard {\n  run() {}\n}\nexport { BasicAuthGuard };\n'),
			file('entries/auth/basicAuthGuard.js', 'export * from "../../index.js";\n'),
		];

		expect(duplicatedClasses(['BasicAuthGuard'], files).size).toBe(0);
	});

	test('a class copied into two live bundles fails, renamed copies included', () => {
		const files = [
			file('index.js', 'class BasicAuthGuard {\n}\nexport { BasicAuthGuard };\n'),
			file(
				'entries/auth/basicAuthGuard.js',
				'class BasicAuthGuard2 {\n}\nexport { BasicAuthGuard2 as BasicAuthGuard };\n',
			),
		];

		expect(duplicatedClasses(['BasicAuthGuard'], files).get('BasicAuthGuard')).toEqual([
			{ path: 'index.js', identifier: 'BasicAuthGuard' },
			{ path: 'entries/auth/basicAuthGuard.js', identifier: 'BasicAuthGuard2' },
		]);
	});

	test('two live copies in one file also fail', () => {
		const source = 'class Job {\n}\nclass Job2 {\n}\nexport { Job, Job2 };\n';

		expect(duplicatedClasses(['Job'], [file('queue.js', source)]).get('Job')).toHaveLength(2);
	});

	test('an unreferenced copy, named only inside its own body, also fails', () => {
		const dead =
			'class TableQuery3 {\n  check(value) {\n    return value instanceof TableQuery3;\n  }\n}\n';

		expect(
			duplicatedClasses(
				['TableQuery'],
				[
					file('index.js', `${dead}import { TableQuery } from "#strata-orm-runtime";\n`),
					file('internal/ormRuntime.js', 'class TableQuery {\n}\nexport { TableQuery };\n'),
				],
			).get('TableQuery'),
		).toEqual([
			{ path: 'index.js', identifier: 'TableQuery3' },
			{ path: 'internal/ormRuntime.js', identifier: 'TableQuery' },
		]);
	});

	test('class expressions and indented declarations count', () => {
		expect(
			classDefinitions('Model', file('a.js', 'var Model = class {\n};\nexport { Model };\n')),
		).toHaveLength(1);
		expect(
			classDefinitions(
				'Model',
				file('b.js', 'function f() {\n  class Model {\n  }\n  return Model;\n}\n'),
			),
		).toHaveLength(1);
	});
});

describe('module ownership check', () => {
	const token = 'var APPLICATION_EVENT_BUS_TOKEN = createServiceToken("bootstrap.events");\n';

	test('a module inlined by two built files fails even when nothing exports its token', () => {
		const files = [
			file('index.js', `// ../../src/bootstrap/events.ts\n${token}`),
			file(
				'entries/events.js',
				`// ../../../src/bootstrap/events.ts\n${token}export { APPLICATION_EVENT_BUS_TOKEN };\n`,
			),
		];

		expect(duplicatedModules(files).get('src/bootstrap/events.ts')).toEqual([
			'index.js',
			'entries/events.js',
		]);
	});

	test('a module split across one shared chunk, and shims importing that chunk, pass', () => {
		const files = [
			file(
				'chunks/index-a.js',
				`// ../../src/core/storage/storage.ts\nfunction a() {}\n// ../../src/core/storage/storage.ts\nfunction b() {}\n`,
			),
			file(
				'entries/storage/storage.js',
				'import { a } from "../../chunks/index-a.js";\nexport { a };\n',
			),
			file('index.js', 'export { a } from "./chunks/index-a.js";\n'),
		];

		expect(duplicatedModules(files).size).toBe(0);
	});

	test('a core module inlined into a bootstrap bundle counts as a second copy', () => {
		const files = [
			file('core/dist/chunks/x.js', '// ../../src/core/runtime/executionContext.ts\n'),
			file('bootstrap/dist/index.js', '// ../../src/core/runtime/executionContext.ts\n'),
		];

		expect([...duplicatedModules(files).keys()]).toEqual(['src/core/runtime/executionContext.ts']);
	});
});
