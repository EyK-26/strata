/**
 * Import rules for application source: one table, one scanner.
 *
 * Bun's parser reports every executable edge (static imports, re-exports, side-effect imports,
 * dynamic `import()` and `require()`) of `.ts` and `.tsx` files, and fails on source it cannot
 * parse. TypeScript erases type-only imports before Bun sees them, so a token pass adds the
 * `import type`/`export type` declarations and `import('...')` type queries. Comments, strings and
 * template literals are not imports in either pass.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join, posix, relative } from 'node:path';

import { createScanner, SyntaxKind, tokenIsIdentifierOrKeyword } from 'typescript/ast';

export type ImportKind =
	'import-statement' | 'dynamic-import' | 'require-call' | 'require-resolve' | 'type-import';

export interface ModuleImport {
	path: string;
	kind: ImportKind;
}

export interface ImportRule {
	name: string;
	/** Why the import is refused and what to use instead. */
	message: string;
	/** `file` is relative to the base the check runs from. */
	forbids(specifier: string, file: string): boolean;
}

export interface ImportScope {
	/** Directories to scan, relative to the base the check runs from. */
	roots: readonly string[];
	/** Files the rules do not apply to, relative to the base. */
	exempt?: readonly string[];
	rules: readonly ImportRule[];
}

export interface ImportViolation {
	file: string;
	rule: string;
	specifier?: string;
	kind?: ImportKind;
	message: string;
}

const SCANNED_EXTENSIONS = ['.ts', '.tsx'];

const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist']);

/**
 * A layer of the framework checkout imports relatively inside itself, and by `#` alias only the
 * layers below it.
 */
function layer(directory: string, below: readonly string[]): ImportRule {
	return {
		name: 'layer-direction',
		message: `import relatively inside ${directory}, and by # alias only a layer below it`,
		forbids: (specifier, file) => {
			if (specifier.startsWith('/') || /^#.*\/\.\.\//.test(specifier)) {
				return true;
			}

			if (specifier.startsWith('.')) {
				const path = posix.normalize(posix.join(posix.dirname(file), specifier));

				return !path.startsWith(`${directory}/`) && !path.endsWith('/package.json');
			}

			const alias = /^#([a-z]+)\//.exec(specifier)?.[1];

			return specifier.startsWith('@getstrata/') || (!!alias && !below.includes(alias));
		},
	};
}

export const CORE_DIRECTION = layer('src/core', []);

export const BOOTSTRAP_DIRECTION = layer('src/bootstrap', ['core']);

export const CLI_DIRECTION = layer('packages/strata-framework/cli', ['core', 'bootstrap']);

export const PUBLIC_DIRECTION = layer('packages/strata-framework/src', ['core', 'bootstrap']);

export const GENERATOR_DIRECTION = layer('packages/create-strata', ['core', 'bootstrap', 'cli']);

/** The ORM's internals bypass workspace scoping, so few modules may reach them. */
export const ORM_INTERNALS: ImportRule = {
	name: 'orm-internals',
	message:
		'ormInternal, modelFacade, modelMapper and tableQuery are for core/database, core/workspace and core/events/outbox',
	forbids: (specifier, file) =>
		/(^|\/)(ormInternal|modelFacade|modelMapper|tableQuery)(\.ts)?$/.test(specifier) &&
		!/^src\/core\/(database|workspace|events\/outbox)\//.test(file),
};

/** A relative import that resolves outside the scanned base, such as framework checkout source. */
export const OUTSIDE_APPLICATION: ImportRule = {
	name: 'outside-application',
	message: 'import from @getstrata/framework/<area>, not a path outside the application',
	forbids: (specifier, file) =>
		specifier.startsWith('.') &&
		posix.normalize(posix.join(posix.dirname(file), specifier)).startsWith('../'),
};

/** The framework checkout. */
export const REPOSITORY_SCOPES: readonly ImportScope[] = [
	{ roots: ['src/core'], rules: [CORE_DIRECTION, ORM_INTERNALS] },
	{ roots: ['src/bootstrap'], rules: [BOOTSTRAP_DIRECTION, ORM_INTERNALS] },
	{ roots: ['packages/strata-framework/cli'], rules: [CLI_DIRECTION, ORM_INTERNALS] },
	{ roots: ['packages/strata-framework/src'], rules: [PUBLIC_DIRECTION, ORM_INTERNALS] },
	{ roots: ['packages/create-strata'], rules: [GENERATOR_DIRECTION, ORM_INTERNALS] },
];

/** What the framework package is made of; an application names none of it. */
export const FRAMEWORK_INTERNALS: ImportRule = {
	name: 'framework-internals',
	message: 'import from @getstrata/framework/<area>, such as @getstrata/framework/model or /routes',
	forbids: (specifier) => /^(#(core|bootstrap|cli)\/|@getstrata\/(?!framework\/))/.test(specifier),
};

export const GENERATED_APP_RULES: readonly ImportRule[] = [
	OUTSIDE_APPLICATION,
	FRAMEWORK_INTERNALS,
];

/**
 * A generated application (server source, React pages and tests) reaches the framework only
 * through the framework package.
 */
export const GENERATED_APP_SCOPES: readonly ImportScope[] = [
	{ roots: ['src', 'resources', 'tests'], rules: GENERATED_APP_RULES },
];

interface Token {
	kind: SyntaxKind;
	text: string;
	value: string;
}

/** Tokens after which `/` divides; after any other token it starts a regular expression. */
const OPERAND_ENDS = new Set<SyntaxKind>([
	SyntaxKind.Identifier,
	SyntaxKind.PrivateIdentifier,
	SyntaxKind.NumericLiteral,
	SyntaxKind.BigIntLiteral,
	SyntaxKind.StringLiteral,
	SyntaxKind.RegularExpressionLiteral,
	SyntaxKind.NoSubstitutionTemplateLiteral,
	SyntaxKind.TemplateTail,
	SyntaxKind.CloseParenToken,
	SyntaxKind.CloseBracketToken,
	SyntaxKind.CloseBraceToken,
	SyntaxKind.PlusPlusToken,
	SyntaxKind.MinusMinusToken,
	SyntaxKind.ThisKeyword,
	SyntaxKind.SuperKeyword,
	SyntaxKind.TrueKeyword,
	SyntaxKind.FalseKeyword,
	SyntaxKind.NullKeyword,
]);

/**
 * Tokens with template literals and regular expressions rescanned, so their text never looks like
 * code. Without a parser some text (JSX children, for one) can still scan oddly; the scanner then
 * skips a character, so a confusion stays local and never stops the scan.
 */
function tokensOf(source: string): Token[] {
	const scanner = createScanner(true, undefined, source);

	const tokens: Token[] = [];

	const templates: number[] = [];

	let previousEnd = -1;

	for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
		const top = templates.length - 1;

		if (kind === SyntaxKind.CloseBraceToken && top >= 0) {
			if (templates[top] === 0) {
				kind = scanner.reScanTemplateToken(false);

				if (kind === SyntaxKind.TemplateTail) {
					templates.pop();
				}
			} else {
				templates[top] = (templates[top] ?? 0) - 1;
			}
		} else if (kind === SyntaxKind.OpenBraceToken && top >= 0) {
			templates[top] = (templates[top] ?? 0) + 1;
		} else if (
			(kind === SyntaxKind.SlashToken || kind === SyntaxKind.SlashEqualsToken) &&
			!OPERAND_ENDS.has(tokens.at(-1)?.kind ?? SyntaxKind.Unknown)
		) {
			kind = scanner.reScanSlashToken();
		}

		if (kind === SyntaxKind.TemplateHead) {
			templates.push(0);
		}

		const end = scanner.getTokenEnd();

		if (end <= previousEnd) {
			scanner.resetTokenState(previousEnd + 1);
			previousEnd += 1;
			continue;
		}

		previousEnd = end;
		tokens.push({ kind, text: scanner.getTokenText(), value: scanner.getTokenValue() });
	}

	return tokens;
}

/** Module specifiers of declarations and `import('...')` expressions, type-only ones included. */
function declaredImports(source: string): string[] {
	const tokens = tokensOf(source);

	const paths: string[] = [];

	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];

		const previous = tokens[index - 1]?.text;

		if (!token || (token.text !== 'import' && token.text !== 'export') || previous === '.') {
			continue;
		}

		const next = tokens[index + 1];

		if (token.text === 'import' && next?.text === '(') {
			const specifier = tokens[index + 2];

			if (specifier?.kind === SyntaxKind.StringLiteral) {
				paths.push(specifier.value);
			}

			continue;
		}

		if (token.text === 'import' && next?.kind === SyntaxKind.StringLiteral) {
			paths.push(next.value);
			continue;
		}

		// An import or re-export clause holds only names, `type`, `as`, braces, commas and `*`.
		for (let cursor = index + 1; cursor < tokens.length; cursor++) {
			const current = tokens[cursor];

			if (current?.text === 'from' && cursor > index + 1) {
				const specifier = tokens[cursor + 1];

				if (specifier?.kind === SyntaxKind.StringLiteral) {
					paths.push(specifier.value);
				}

				break;
			}

			if (
				!current ||
				!(tokenIsIdentifierOrKeyword(current.kind) || ['{', '}', ',', '*'].includes(current.text))
			) {
				break;
			}
		}
	}

	return paths;
}

/**
 * Every module a source file names: Bun's executable imports, then the type-only ones Bun erased.
 * Throws when Bun cannot parse the source.
 */
export function moduleImports(source: string, file: string): ModuleImport[] {
	// Bun's transpiler refuses a shebang line.
	const code = source.replace(/^#!.*/, '');

	const transpiler = new Bun.Transpiler({ loader: file.endsWith('.tsx') ? 'tsx' : 'ts' });

	const imports: ModuleImport[] = transpiler
		.scanImports(code)
		.map(({ path, kind }) => ({ path, kind: kind as ImportKind }));

	const seen = new Set(imports.map(({ path }) => path));

	for (const path of declaredImports(code)) {
		if (!seen.has(path)) {
			seen.add(path);
			imports.push({ path, kind: 'type-import' });
		}
	}

	return imports;
}

async function sourceFiles(directory: string): Promise<string[]> {
	const files: string[] = [];

	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);

		if (entry.isDirectory()) {
			if (!SKIPPED_DIRECTORIES.has(entry.name)) {
				files.push(...(await sourceFiles(path)));
			}
		} else if (SCANNED_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) {
			files.push(path);
		}
	}

	return files;
}

/**
 * The first runtime import cycle among the files under `root`, as the files it runs through, or
 * undefined. Type-only and dynamic imports do not run while a module loads; `#name/` is
 * `src/name/`.
 */
export async function importCycle(base: string, root: string): Promise<string[] | undefined> {
	const graph = new Map<string, string[]>();

	for (const path of (await sourceFiles(join(base, root))).sort()) {
		const file = relative(base, path).replaceAll('\\', '/');

		graph.set(
			file,
			moduleImports(await readFile(path, 'utf8'), file)
				.filter(({ kind }) => kind === 'import-statement' || kind === 'require-call')
				.map(({ path }) =>
					path.startsWith('.') ? posix.join(posix.dirname(file), path) : path.replace(/^#/, 'src/'),
				),
		);
	}

	const done = new Set<string>();

	const trail: string[] = [];

	const visit = (file: string): string[] | undefined => {
		if (trail.includes(file)) {
			return [...trail.slice(trail.indexOf(file)), file];
		}

		if (done.has(file)) {
			return undefined;
		}

		trail.push(file);

		for (const target of graph.get(file) ?? []) {
			const next = [target, `${target}.ts`, `${target}.tsx`, `${target}/index.ts`].find((name) =>
				graph.has(name),
			);

			const cycle = next ? visit(next) : undefined;

			if (cycle) {
				return cycle;
			}
		}

		trail.pop();
		done.add(file);

		return undefined;
	};

	for (const file of graph.keys()) {
		const cycle = visit(file);

		if (cycle) {
			return cycle;
		}
	}

	return undefined;
}

/** Apply each scope's rules under `base`. A missing or empty root is a violation. */
export async function checkImportRules(
	base: string,
	scopes: readonly ImportScope[],
): Promise<{ scanned: number; violations: ImportViolation[] }> {
	const violations: ImportViolation[] = [];

	const scannedFiles = new Set<string>();

	for (const scope of scopes) {
		const exempt = new Set(scope.exempt);

		for (const root of scope.roots) {
			let files: string[];

			try {
				files = await sourceFiles(join(base, root));
			} catch (error) {
				violations.push({
					file: root,
					rule: 'scan-root',
					message: `cannot read the scan root: ${String(error)}`,
				});
				continue;
			}

			if (!files.length) {
				violations.push({ file: root, rule: 'scan-root', message: 'the scan root has no source' });
			}

			for (const path of files) {
				const file = relative(base, path).replaceAll('\\', '/');

				scannedFiles.add(file);

				if (exempt.has(file)) {
					continue;
				}

				let imports: ModuleImport[];

				try {
					imports = moduleImports(await readFile(path, 'utf8'), file);
				} catch (error) {
					violations.push({ file, rule: 'syntax', message: `cannot parse: ${String(error)}` });
					continue;
				}

				for (const { path: specifier, kind } of imports) {
					for (const rule of scope.rules) {
						if (rule.forbids(specifier, file)) {
							violations.push({ file, rule: rule.name, specifier, kind, message: rule.message });
						}
					}
				}
			}
		}
	}

	return { scanned: scannedFiles.size, violations };
}

export function formatViolation(violation: ImportViolation): string {
	const edge = violation.specifier ? ` '${violation.specifier}' (${violation.kind})` : '';

	return `${violation.file}:${edge} ${violation.rule}: ${violation.message}`;
}
