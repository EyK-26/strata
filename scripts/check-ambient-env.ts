#!/usr/bin/env bun
/**
 * CI gate: ratchets on ambient environment reads in framework source.
 *
 * Framework code should read settings from the environment snapshot the application booted
 * with, passed in by its caller. A `process.env` read, or a zero-argument call that falls back
 * to `process.env`, reads the live process instead: generated-app defaults are missing there,
 * a test that passes `environment` is ignored, and two reads of one setting can disagree.
 * The limit must equal the current count, so removing a read also lowers the limit.
 *
 * Counted, once each: `process.env`, `globalThis.process.env`, `Bun.env` and `import.meta.env`
 * (casts included), `env` destructured from `process`, every `env = process.env` parameter
 * default, and each call that leaves such an argument out or passes `undefined` for it, also
 * through a renamed import. Also follows named class expressions, static methods,
 * direct super() calls and local environment aliases. Destructured parameter defaults
 * count omitted arguments. Object contents at a call site are not inferred.
 * Not counted, as finding them needs type information: instance methods with such a
 * default, default exports, and an optional `env` passed through and defaulted further in.
 * Helpers are matched by name across files, so give each helper a distinct name.
 */
import { parseForESLint } from 'eslint-parser-oxc';

/** Exact number of ambient environment reads allowed under src/core and src/bootstrap. */
export const AMBIENT_ENV_LIMIT = 32;

type AstNode = { type: string; [key: string]: unknown };

function isAstNode(value: unknown): value is AstNode {
	return (
		typeof value === 'object' && value !== null && typeof Reflect.get(value, 'type') === 'string'
	);
}

function named(node: unknown, name: string): boolean {
	return (
		isAstNode(node) &&
		((node.type === 'Identifier' && node.name === name) ||
			(node.type === 'Literal' && node.value === name))
	);
}

/** The expression inside any casts and parentheses. */
function unwrapped(node: unknown): unknown {
	let current = node;

	while (
		isAstNode(current) &&
		[
			'TSAsExpression',
			'TSNonNullExpression',
			'TSSatisfiesExpression',
			'ParenthesizedExpression',
		].includes(current.type)
	) {
		current = current.expression;
	}

	return current;
}

/** `process`, or `globalThis.process`. */
function isProcess(node: unknown): boolean {
	const target = unwrapped(node);

	return (
		named(target, 'process') ||
		(isAstNode(target) &&
			target.type === 'MemberExpression' &&
			named(unwrapped(target.object), 'globalThis') &&
			named(target.property, 'process'))
	);
}

/** `import.meta`. */
function isImportMeta(node: unknown): boolean {
	return (
		isAstNode(node) &&
		node.type === 'MetaProperty' &&
		named(node.meta, 'import') &&
		named(node.property, 'meta')
	);
}

/**
 * `process.env`, `Bun.env` or `import.meta.env`. Only the member expression itself matches, so a
 * cast around it (`process.env as Env`) is one read, not one per wrapper.
 */
function isProcessEnv(node: unknown): boolean {
	if (!isAstNode(node) || node.type !== 'MemberExpression' || !named(node.property, 'env')) {
		return false;
	}

	const object = unwrapped(node.object);

	return isProcess(object) || named(object, 'Bun') || isImportMeta(object);
}

/**
 * An argument that leaves a default in place: the identifier `undefined` or `void …`, cast or
 * not. The string `'undefined'` is a value, so it does not count.
 */
function isUndefinedArgument(node: unknown): boolean {
	const argument = unwrapped(node);

	return (
		isAstNode(argument) &&
		((argument.type === 'Identifier' && argument.name === 'undefined') ||
			(argument.type === 'UnaryExpression' && argument.operator === 'void'))
	);
}

/** `const { env } = process`. */
function destructuresEnv(node: AstNode): boolean {
	return (
		node.type === 'VariableDeclarator' &&
		isProcess(node.init) &&
		isAstNode(node.id) &&
		node.id.type === 'ObjectPattern' &&
		Array.isArray(node.id.properties) &&
		node.id.properties.some((property) => isAstNode(property) && named(property.key, 'env'))
	);
}

type ClassScope = { name?: string; base?: string };

function walk(
	source: string,
	filePath: string,
	visit: (node: AstNode, scope: ClassScope) => void,
): void {
	const { ast } = parseForESLint(source, { filePath, sourceType: 'module' });

	const step = (node: AstNode, enclosing: ClassScope, parent?: AstNode): void => {
		let scope = enclosing;

		if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
			const id = parent?.type === 'VariableDeclarator' ? parent.id : node.id;

			scope = {
				name: isAstNode(id) ? String(id.name) : undefined,
				base: isAstNode(node.superClass) ? String(node.superClass.name) : undefined,
			};
		}

		visit(node, scope);

		for (const [key, value] of Object.entries(node)) {
			if (key === 'parent') {
				continue;
			}

			for (const child of Array.isArray(value) ? value : [value]) {
				if (isAstNode(child)) {
					step(child, scope, node);
				}
			}
		}
	};

	if (isAstNode(ast)) {
		step(ast, {});
	}
}

/** The name and parameters of a function declaration, or of a function assigned to a const. */
function namedFunction(
	node: AstNode,
	scope: ClassScope,
): { name: string; params: unknown[] } | undefined {
	if (
		node.type === 'MethodDefinition' &&
		scope.name &&
		isAstNode(node.value) &&
		Array.isArray(node.value.params)
	) {
		if (node.kind === 'constructor') {
			return { name: scope.name, params: node.value.params };
		}

		if (node.static && isAstNode(node.key) && node.key.type === 'Identifier') {
			return { name: `${scope.name}.${node.key.name}`, params: node.value.params };
		}
	}

	const target = node.type === 'VariableDeclarator' ? node.init : node;

	const id = node.id;

	if (
		!isAstNode(target) ||
		!Array.isArray(target.params) ||
		!isAstNode(id) ||
		id.type !== 'Identifier'
	) {
		return undefined;
	}

	return { name: String(id.name), params: target.params };
}

/**
 * Names of functions with a parameter that defaults to `process.env`, mapped to that
 * parameter's position. A call that stops before the position reads the live process.
 */
export function ambientDefaultHelpers(
	source: string,
	filePath = 'source.ts',
	known: ReadonlyMap<string, number> = new Map(),
): Map<string, number> {
	const helpers = new Map<string, number>();

	const aliases = new Set<string>();

	function readsEnvironment(value: unknown): boolean {
		const target = unwrapped(value);

		return (
			isProcessEnv(target) ||
			(isAstNode(target) && target.type === 'Identifier' && aliases.has(String(target.name)))
		);
	}

	walk(source, filePath, (node, scope) => {
		if (
			node.type === 'VariableDeclarator' &&
			isAstNode(node.id) &&
			node.id.type === 'Identifier' &&
			readsEnvironment(node.init)
		) {
			aliases.add(String(node.id.name));
		}

		const fn = namedFunction(node, scope);

		const position =
			fn?.params.findIndex((parameter) => {
				const param =
					isAstNode(parameter) && parameter.type === 'TSParameterProperty'
						? parameter.parameter
						: parameter;

				if (!isAstNode(param) || param.type !== 'AssignmentPattern') {
					return false;
				}

				const value = unwrapped(param.right);

				if (
					isAstNode(param.left) &&
					param.left.type === 'ObjectPattern' &&
					Array.isArray(param.left.properties)
				) {
					return param.left.properties.some(
						(field) =>
							isAstNode(field) &&
							isAstNode(field.value) &&
							field.value.type === 'AssignmentPattern' &&
							readsEnvironment(field.value.right),
					);
				}

				if (readsEnvironment(value)) {
					return true;
				}

				if (
					!isAstNode(value) ||
					value.type !== 'CallExpression' ||
					!isAstNode(value.callee) ||
					!Array.isArray(value.arguments)
				) {
					return false;
				}

				const slot = known.get(String(value.callee.name));

				return (
					slot !== undefined &&
					(slot >= value.arguments.length || isUndefinedArgument(value.arguments[slot]))
				);
			}) ?? -1;

		if (fn !== undefined && position >= 0) {
			helpers.set(fn.name, position);
		}
	});

	return helpers;
}

/** Helpers imported under another name, keyed by the local name. */
function renamedImports(
	source: string,
	filePath: string,
	helpers: ReadonlyMap<string, number>,
): Map<string, number> {
	const renamed = new Map<string, number>();

	walk(source, filePath, (node) => {
		if (node.type !== 'ImportSpecifier' || !isAstNode(node.imported) || !isAstNode(node.local)) {
			return;
		}

		const position = helpers.get(String(node.imported.name ?? node.imported.value));

		if (position !== undefined) {
			renamed.set(String(node.local.name), position);
		}
	});

	return renamed;
}

/**
 * Counts `process.env` reads, and calls that leave out (or pass `undefined` for) an argument
 * the callee defaults to `process.env`.
 */
export function countAmbientEnvReads(
	source: string,
	filePath = 'source.ts',
	helpers: ReadonlyMap<string, number> = ambientDefaultHelpers(source, filePath),
): number {
	const callable = new Map([...helpers, ...renamedImports(source, filePath, helpers)]);

	let count = 0;

	walk(source, filePath, (node, scope) => {
		if (isProcessEnv(node) || destructuresEnv(node)) {
			count += 1;
		}

		if (
			(node.type === 'CallExpression' || node.type === 'NewExpression') &&
			isAstNode(node.callee) &&
			Array.isArray(node.arguments) &&
			!node.arguments.some((argument) => isAstNode(argument) && argument.type === 'SpreadElement')
		) {
			const callee = node.callee;

			const name =
				callee.type === 'Super'
					? scope.base
					: callee.type === 'Identifier'
						? String(callee.name)
						: callee.type === 'MemberExpression' &&
							  isAstNode(callee.object) &&
							  callee.object.type === 'Identifier' &&
							  isAstNode(callee.property) &&
							  !callee.computed
							? `${callee.object.name}.${callee.property.name}`
							: undefined;

			const position = name === undefined ? undefined : callable.get(name);

			if (
				position !== undefined &&
				(node.arguments.length <= position || isUndefinedArgument(node.arguments[position]))
			) {
				count += 1;
			}
		}
	});

	return count;
}

/** Per-file counts over a set of sources, with helpers shared across all of them. */
export function countSources(sources: ReadonlyMap<string, string>): Array<[string, number]> {
	const helpers = new Map<string, number>();

	for (const [path, source] of sources) {
		for (const [name, position] of ambientDefaultHelpers(source, path)) {
			helpers.set(name, Math.min(position, helpers.get(name) ?? position));
		}
	}

	// Follow defaults such as constructor(private keys = configuredKeys()) across files.
	let changed = true;

	while (changed) {
		changed = false;
		for (const [path, source] of sources) {
			if (!source.includes('=')) {
				continue;
			}

			const known = new Map([...helpers, ...renamedImports(source, path, helpers)]);

			for (const [name, index] of ambientDefaultHelpers(source, path, known)) {
				if (index < (helpers.get(name) ?? Infinity)) {
					helpers.set(name, index);
					changed = true;
				}
			}
		}
	}

	const perFile: Array<[string, number]> = [];

	for (const [path, source] of sources) {
		const count = countAmbientEnvReads(source, path, helpers);

		if (count > 0) {
			perFile.push([path, count]);
		}
	}

	return perFile;
}

export function checkAmbientEnvRatchet(count: number, limit: number): string[] {
	if (count > limit) {
		return [
			`Found ${count} ambient environment reads in src/core and src/bootstrap (limit ${limit}). Take the value from the caller's environment snapshot instead; raise AMBIENT_ENV_LIMIT in scripts/check-ambient-env.ts only with a documented reason.`,
		];
	}

	if (count < limit) {
		return [
			`Found ${count} ambient environment reads in src/core and src/bootstrap, below the limit of ${limit}. Lower AMBIENT_ENV_LIMIT in scripts/check-ambient-env.ts to ${count}.`,
		];
	}

	return [];
}

if (import.meta.main) {
	const sources = new Map<string, string>();

	for await (const path of new Bun.Glob('src/{core,bootstrap}/**/*.ts').scan('.')) {
		sources.set(path, await Bun.file(path).text());
	}

	const perFile = countSources(sources);

	const total = perFile.reduce((sum, [, count]) => sum + count, 0);

	const failures = checkAmbientEnvRatchet(total, AMBIENT_ENV_LIMIT);

	if (failures.length > 0) {
		console.error(failures.join('\n'));
		for (const [path, count] of perFile.sort((a, b) => b[1] - a[1]).slice(0, 20)) {
			console.error(`  ${count}  ${path}`);
		}

		process.exit(1);
	}

	console.log(
		`Ambient environment reads in src/core and src/bootstrap: ${total} (limit ${AMBIENT_ENV_LIMIT}).`,
	);
}
