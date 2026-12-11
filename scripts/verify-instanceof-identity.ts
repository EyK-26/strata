#!/usr/bin/env bun
/**
 * Fail when a class that source code checks with `instanceof` is defined in more than one built
 * file. Each bundled entry carries its own copy of what it inlines, so an instance created from
 * one public entry is not `instanceof` the copy another entry checks against. Such classes must
 * ship from one module: a shared shim (scripts/core-shared-subpaths.ts) or a canonical
 * standalone subpath.
 *
 * Copies the bundler leaves unreferenced (only named inside their own body) cannot create
 * instances, so they are ignored.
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

/** Class names that source code compares instances against. */
export function instanceofTargets(source: string): Set<string> {
	return new Set([...source.matchAll(INSTANCEOF)].map((match) => match[1] ?? ''));
}

function occurrences(source: string, identifier: string): number[] {
	return [
		...source.matchAll(new RegExp(`(?<![\\w$])${escapeIdentifier(identifier)}(?![\\w$])`, 'g')),
	].map((match) => match.index ?? 0);
}

/** Live definitions of `name` (or a bundler rename such as `Name2`) in one built file. */
export function liveClassDefinitions(name: string, file: BuiltFile): ClassDefinition[] {
	const declaration = new RegExp(
		`^([ \\t]*)(?:class (${escapeIdentifier(name)}\\d*)\\b|(?:var|let|const) (${escapeIdentifier(name)}\\d*) = class\\b)`,
		'gm',
	);

	const definitions: ClassDefinition[] = [];

	for (const match of file.source.matchAll(declaration)) {
		const identifier = match[2] ?? match[3] ?? name;

		const start = match.index ?? 0;

		const closing = new RegExp(`\\n${match[1] ?? ''}}`, 'g');

		closing.lastIndex = start;

		const end = closing.exec(file.source)?.index ?? file.source.length;

		const usedOutsideBody = occurrences(file.source, identifier).some(
			(index) => index < start || index > end,
		);

		if (usedOutsideBody) {
			definitions.push({ path: file.path, identifier });
		}
	}

	return definitions;
}

/** Every checked class with more than one live definition across the built files. */
export function duplicatedClasses(
	names: Iterable<string>,
	files: readonly BuiltFile[],
): Map<string, ClassDefinition[]> {
	const duplicated = new Map<string, ClassDefinition[]>();

	for (const name of names) {
		const definitions = files.flatMap((file) => liveClassDefinitions(name, file));

		if (definitions.length > 1) {
			duplicated.set(name, definitions);
		}
	}

	return duplicated;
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

		built.push(...(await readTree('**/*.js', directory)));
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
			'Ship each from one module: add its subpath to CORE_SHARED_SUBPATHS or make it a canonical standalone subpath (scripts/core-shared-subpaths.ts).',
		);
		process.exit(1);
	}

	console.log(
		`Instanceof class identities OK (${names.size} classes checked across ${built.length} built files).`,
	);
}
