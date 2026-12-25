#!/usr/bin/env bun
/**
 * Fail when a class that source code checks with `instanceof` is defined in more than one built
 * file. Each bundled entry carries its own copy of what it inlines, so an instance created from
 * one public entry is not `instanceof` the copy another entry checks against. Such classes must
 * ship from one module: a shared shim (scripts/core-shared-subpaths.ts) or a canonical
 * standalone subpath.
 *
 * Every copy counts, including one nothing references: it cannot create instances yet, but it
 * shows the module reached the bundle twice (a second import path, or a subpath bundle that
 * inlines it), which duplicates its code and splits identity as soon as the copy is used.
 * The check cannot tell which copy is unused, so the report lists them all.
 */
import { join, relative } from 'node:path';

interface BuiltFile {
	path: string;
	source: string;
}

interface ClassDefinition {
	path: string;
	identifier: string;
}

const INSTANCEOF = /\binstanceof\s+([A-Z][\w$]*)\b/g;

function escapeIdentifier(value: string): string {
	return value.replace(/[$]/g, '\\$');
}

const ERROR_CLASS = /^[ \t]*(?:export\s+)?class\s+([A-Z][\w$]*)\s+extends\s+[\w$.]*Error\b/gm;

/** Error classes a module exports: an application can catch those with `instanceof`. */
function exportedErrorClasses(source: string): string[] {
	return [...source.matchAll(ERROR_CLASS)]
		.map((match) => match[1] ?? '')
		.filter((name) =>
			new RegExp(
				`export\\s+class\\s+${escapeIdentifier(name)}\\b|export\\s*\\{[^}]*\\b${escapeIdentifier(name)}\\b`,
			).test(source),
		);
}

/**
 * Class names that source code compares instances against, plus every exported error class:
 * an application catches those with `instanceof` even where the framework never does.
 */
export function instanceofTargets(source: string): Set<string> {
	return new Set([
		...[...source.matchAll(INSTANCEOF)].map((match) => match[1] ?? ''),
		...exportedErrorClasses(source),
	]);
}

/** Definitions of `name` (or a bundler rename such as `Name2`) in one built file. */
export function classDefinitions(name: string, file: BuiltFile): ClassDefinition[] {
	const declaration = new RegExp(
		`^[ \\t]*(?:class (${escapeIdentifier(name)}\\d*)\\b|(?:var|let|const) (${escapeIdentifier(name)}\\d*) = class\\b)`,
		'gm',
	);

	return [...file.source.matchAll(declaration)].map((match) => ({
		path: file.path,
		identifier: match[2] ?? match[1] ?? name,
	}));
}

/** Every checked class with more than one definition across the built files. */
export function duplicatedClasses(
	names: Iterable<string>,
	files: readonly BuiltFile[],
): Map<string, ClassDefinition[]> {
	const duplicated = new Map<string, ClassDefinition[]>();

	for (const name of names) {
		const definitions = files.flatMap((file) => classDefinitions(name, file));

		if (definitions.length > 1) {
			duplicated.set(name, definitions);
		}
	}

	return duplicated;
}

const MODULE_MARKER = /^\/\/ (?:\.\.\/)*(src\/\S+\.tsx?)$/gm;

/**
 * Source modules that more than one built file defines. Bun marks each inlined module with a
 * `// <path>` comment; a module that two files carry has two copies of every token, symbol,
 * class, WeakMap and registry it creates, whether or not any of them is exported. Bun may split
 * one module across several places of the same file, which is still one copy.
 */
export function duplicatedModules(files: readonly BuiltFile[]): Map<string, string[]> {
	const owners = new Map<string, string[]>();

	for (const file of files) {
		for (const module of new Set(
			[...file.source.matchAll(MODULE_MARKER)].map((match) => match[1] ?? ''),
		)) {
			owners.set(module, [...(owners.get(module) ?? []), file.path]);
		}
	}

	return new Map([...owners].filter(([, paths]) => paths.length > 1));
}

async function readTree(pattern: string, root: string): Promise<BuiltFile[]> {
	const files: BuiltFile[] = [];

	for await (const path of new Bun.Glob(pattern).scan(root)) {
		files.push({ path: join(root, path), source: await Bun.file(join(root, path)).text() });
	}

	return files;
}

if (import.meta.main) {
	const repository = join(import.meta.dir, '..');

	const names = new Set<string>();

	for (const file of await readTree('src/**/*.ts', repository)) {
		for (const name of instanceofTargets(file.source)) {
			names.add(name);
		}
	}

	const built: BuiltFile[] = [];

	for (const dist of ['packages/strata-core/dist', 'packages/strata-bootstrap/dist']) {
		const directory = join(repository, dist);

		if (!(await Bun.file(join(directory, 'index.js')).exists())) {
			console.error(`${dist} is not built; build the packages first.`);
			process.exit(1);
		}

		const files = await readTree('**/*.js', directory);

		// Bootstrap's browser entries are a graph of their own, which no server process loads.
		const browser = join(repository, 'packages/strata-bootstrap/dist/browser', '/');

		built.push(...files.filter((file) => !file.path.startsWith(browser)));
	}

	const modules = duplicatedModules(built);

	if (modules.size > 0) {
		console.error('Source modules are bundled into more than one built file:');

		for (const [module, paths] of modules) {
			console.error(`- ${module}: ${paths.map((path) => relative(repository, path)).join(', ')}`);
		}

		console.error(
			'Each copy owns its own service tokens, symbols, classes and registries. Build every entry of a package in one splitting graph (scripts/build-core.ts, scripts/build-bootstrap.ts) and import another package only through its public subpaths.',
		);
		process.exit(1);
	}

	const duplicated = duplicatedClasses(names, built);

	if (duplicated.size > 0) {
		console.error('Classes checked with instanceof are defined in more than one built file:');

		for (const [name, definitions] of duplicated) {
			console.error(`- ${name}:`);

			for (const definition of definitions) {
				console.error(`    ${definition.identifier} in ${relative(repository, definition.path)}`);
			}
		}

		console.error(
			'Ship each from one module. Two copies in one file (a renamed `Name2`) usually mean the module is imported by a second path, for example a relative import of a module the bundle already loads from #strata-orm-runtime: import it the same way everywhere. Copies in different files mean a bundled subpath inlines the module: add the subpath to CORE_SHARED_SUBPATHS or make the module a canonical standalone subpath (scripts/core-shared-subpaths.ts).',
		);
		process.exit(1);
	}

	console.log(
		`Instanceof class identities OK (${names.size} classes checked across ${built.length} built files; every source module has one owner).`,
	);
}
