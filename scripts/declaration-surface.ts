/**
 * What an application's types can reach: everything a published export refers to, followed
 * statement by statement through emitted declarations (TypeScript 7 has no compiler API).
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** How the framework assembles a boot. Applications declare services; none of this is theirs. */
const INTERNAL_NAMES = /^(?:ServiceContainer|AssemblyStep|AssemblyContext|BootContainer)$/;

/** A name in one declaration file. */
type Reference = readonly [file: string, name: string];

interface Declarations {
	/** Statements that declare a top-level name; overloads and merges share one. */
	readonly statements: Map<string, string>;
	/** Local and re-exported names that live in another module. `*` is the whole module. */
	readonly imports: Map<string, Readonly<{ from: string; name: string }>>;
	readonly exports: Map<string, string>;
	readonly stars: string[];
}

function declarationFile(base: string): string | undefined {
	const stem = base.replace(/\.js$/, '');

	return [`${stem}.d.ts`, join(stem, 'index.d.ts'), base].find(
		(candidate) => candidate.endsWith('.d.ts') && existsSync(candidate),
	);
}

function specifiers(list: string): Array<readonly [string, string]> {
	return list
		.split(',')
		.map((item) =>
			item
				.trim()
				.replace(/^type /, '')
				.split(/\s+as\s+/),
		)
		.filter(([name]) => name)
		.map(([name = '', alias = name]) => [name, alias] as const);
}

function read(file: string): Declarations {
	const source = readFileSync(file, 'utf8')
		.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '')
		.replace(/^\s*private .*$/gm, '');

	const found: Declarations = {
		statements: new Map(),
		imports: new Map(),
		exports: new Map(),
		stars: [],
	};

	// Emitted declarations start every top-level statement in the first column.
	for (const statement of source.split(/^(?=(?:import|export|declare|interface|type)\b)/m)) {
		const star = /^export (?:type )?\* (?:as (\w+) )?from ['"]([^'"]+)['"]/.exec(statement);

		const list = /^(import|export) (?:type )?\{([^}]*)\}(?:\s*from ['"]([^'"]+)['"])?/.exec(
			statement,
		);

		const namespace = /^import (?:type )?\* as (\w+) from ['"]([^'"]+)['"]/.exec(statement);

		if (star) {
			const [, alias, from = ''] = star;

			if (alias) {
				found.imports.set(alias, { from, name: '*' });
				found.exports.set(alias, alias);
			} else {
				found.stars.push(from);
			}
		} else if (namespace) {
			found.imports.set(namespace[1] ?? '', { from: namespace[2] ?? '', name: '*' });
		} else if (list) {
			const [, kind, names = '', from] = list;

			for (const [name, alias] of specifiers(names)) {
				if (from) {
					found.imports.set(alias, { from, name });
				}

				if (kind === 'export') {
					found.exports.set(alias, from ? alias : name);
				}
			}
		} else {
			const declared =
				/^(export )?(default )?(?:declare )?(?:abstract )?(?:class|interface|type|function|const|let|var|enum|namespace) (\w+)/.exec(
					statement,
				);

			if (declared) {
				const [, exported, fallback, name = ''] = declared;

				found.statements.set(name, (found.statements.get(name) ?? '') + statement);

				if (exported) {
					found.exports.set(fallback ? 'default' : name, name);
				}
			}
		}
	}

	return found;
}

/**
 * Names in `INTERNAL_NAMES` that an export of `entries` is, or names in its declaration,
 * directly or through other declarations. `entries` maps each published specifier to its
 * declaration file.
 */
function internalNamesReachable(entries: ReadonlyMap<string, string>): string[] {
	const files = new Map<string, Declarations>();

	const load = (file: string): Declarations => {
		const known = files.get(file) ?? read(file);

		files.set(file, known);

		return known;
	};

	const moduleFile = (from: string, specifier: string): string | undefined => {
		const target = specifier.startsWith('.')
			? declarationFile(join(dirname(from), specifier))
			: entries.get(specifier);

		return target && resolve(target);
	};

	const found = new Set<string>();

	const seen = new Set<string>();

	const pending: Array<readonly [Reference, string]> = [];

	const exportsOf = (file: string, visited = new Set<string>()): string[] => {
		if (visited.has(file)) {
			return [];
		}

		visited.add(file);

		const { exports, stars } = load(file);

		return [
			...exports.keys(),
			...stars.flatMap((star) => {
				const target = moduleFile(file, star);

				return target ? exportsOf(target, visited) : [];
			}),
		];
	};

	const follow = (file: string, specifier: string, name: string, origin: string): void => {
		const target = moduleFile(file, specifier);

		if (!target) {
			return;
		}

		for (const exported of name === '*' ? exportsOf(target) : [name]) {
			pending.push([[target, exported], origin]);
		}
	};

	for (const [specifier, entry] of entries) {
		for (const name of exportsOf(resolve(entry))) {
			pending.push([[resolve(entry), name], `${specifier} ${name}`]);
		}
	}

	for (const [[file, name], origin] of pending) {
		const declarations = load(file);

		const local = declarations.exports.get(name) ?? name;

		for (const candidate of [name, local, declarations.imports.get(local)?.name ?? '']) {
			if (INTERNAL_NAMES.test(candidate)) {
				found.add(`${origin} exposes ${candidate}`);
			}
		}

		if (seen.has(`${file}#${local}`)) {
			continue;
		}

		seen.add(`${file}#${local}`);

		const imported = declarations.imports.get(local);

		const statement = declarations.statements.get(local);

		if (imported) {
			follow(file, imported.from, imported.name, origin);
		} else if (statement !== undefined) {
			for (const [, specifier = '', member = ''] of statement.matchAll(
				/import\(['"]([^'"]+)['"]\)\.(\w+)/g,
			)) {
				follow(file, specifier, member, origin);
			}

			const rest = statement.replace(/import\([^)]*\)\.\w+|'[^'\n]*'|"[^"\n]*"/g, '');

			for (const [word] of rest.matchAll(/\b[A-Za-z_]\w*\b/g)) {
				if (
					INTERNAL_NAMES.test(word) ||
					declarations.statements.has(word) ||
					declarations.imports.has(word)
				) {
					pending.push([[file, word], origin]);
				}
			}
		} else {
			for (const star of declarations.stars) {
				follow(file, star, local, origin);
			}
		}
	}

	return [...found].sort();
}

export { internalNamesReachable };
