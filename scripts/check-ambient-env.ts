#!/usr/bin/env bun
/**
 * Ratchet on live environment reads in framework source and on calls that omit an
 * argument defaulting to the live environment. Resolve lexical bindings, imports,
 * and statically named properties of object literals and classes without running
 * the source. Alias writes are followed in source order. The `process` module
 * (`node:process` or `process`, imported, re-exported or required) is the global
 * `process`, and its `env` export is the environment. A copy of an object
 * (`{ ...process }`, `Object.assign({}, process)`) keeps the properties no later
 * entry names. Dynamic property names, branches, instance dispatch and the contents
 * of arguments are outside this check.
 */
import { posix } from 'node:path';

import { parseForESLint } from 'eslint-parser-oxc';

export const AMBIENT_ENV_LIMIT = 22;

type AstNode = { type: string; [key: string]: unknown };

type Binding = ReturnType<
	typeof parseForESLint
>['scopeManager']['scopes'][number]['variables'][number];

type Parsed = {
	path: string;
	ast: AstNode;
	bindings: Map<unknown, Binding>;
	parents: Map<AstNode, AstNode>;
};

type Intrinsic =
	| 'globalThis'
	| 'process'
	| 'process module'
	| 'Bun'
	| 'import.meta'
	| 'Reflect'
	| 'Reflect.get'
	| 'getOwnPropertyDescriptor'
	| 'environment';

type Value =
	Intrinsic | { node: AstNode; file: Parsed } | { namespace: Parsed } | { external: string };

function environmentProperty(receiver: Value | undefined, key: string | undefined): boolean {
	return (
		key === 'env' &&
		(receiver === 'process' ||
			receiver === 'process module' ||
			receiver === 'Bun' ||
			receiver === 'import.meta')
	);
}

/** `node:process` and `process` name the module whose default export is the global `process`. */
function processModule(specifier: unknown): boolean {
	const name = keyOf(specifier);

	return name === 'node:process' || name === 'process';
}

function astNode(value: unknown): value is AstNode {
	return (
		typeof value === 'object' && value !== null && typeof Reflect.get(value, 'type') === 'string'
	);
}

function nodes(value: unknown): AstNode[] {
	return Array.isArray(value) ? value.filter(astNode) : [];
}

function walk(
	node: AstNode,
	visit: (node: AstNode, parent?: AstNode) => void,
	parent?: AstNode,
): void {
	visit(node, parent);
	for (const [key, value] of Object.entries(node)) {
		if (key === 'parent') {
			continue;
		}

		for (const child of Array.isArray(value) ? value : [value]) {
			if (astNode(child)) {
				walk(child, visit, node);
			}
		}
	}
}

function parse(source: string, path: string): Parsed {
	const { ast, scopeManager } = parseForESLint(source, { filePath: path, sourceType: 'module' });

	const bindings = new Map<unknown, Binding>();

	const parents = new Map<AstNode, AstNode>();

	for (const scope of scopeManager.scopes) {
		for (const variable of scope.variables) {
			for (const identifier of variable.identifiers) {
				bindings.set(identifier, variable);
			}
		}

		for (const reference of scope.references) {
			if (reference.resolved) {
				bindings.set(reference.identifier, reference.resolved);
			}
		}
	}

	walk(ast, (node, parent) => {
		if (parent) {
			parents.set(node, parent);
		}
	});

	return { path, ast, bindings, parents };
}

function keyOf(node: unknown, computed = false): string | undefined {
	if (!astNode(node)) {
		return undefined;
	}

	if (!computed && node.type === 'Identifier' && typeof node.name === 'string') {
		return node.name;
	}

	if (node.type === 'Literal' && typeof node.value === 'string') {
		return node.value;
	}

	if (node.type === 'TemplateLiteral' && nodes(node.expressions).length === 0) {
		const quasi = nodes(node.quasis)[0]?.value;

		const cooked =
			typeof quasi === 'object' && quasi !== null ? Reflect.get(quasi, 'cooked') : undefined;

		return typeof cooked === 'string' ? cooked : undefined;
	}

	return undefined;
}

function unwrap(node: unknown): unknown {
	while (
		astNode(node) &&
		[
			'TSAsExpression',
			'TSTypeAssertion',
			'TSNonNullExpression',
			'TSSatisfiesExpression',
			'ChainExpression',
			'ParenthesizedExpression',
		].includes(node.type)
	) {
		node = node.expression;
	}

	return node;
}

function argumentOmitted(args: AstNode[], slot: number, file: Parsed): boolean {
	const arg = unwrap(args[slot]);

	return (
		!astNode(arg) ||
		(arg.type === 'Identifier' &&
			arg.name === 'undefined' &&
			!file.bindings.get(arg)?.defs.length) ||
		(arg.type === 'UnaryExpression' && arg.operator === 'void')
	);
}

function isClass(node: AstNode): boolean {
	return node.type === 'ClassDeclaration' || node.type === 'ClassExpression';
}

function patternPath(pattern: unknown, id: unknown): string[] | undefined {
	if (pattern === id) {
		return [];
	}

	if (!astNode(pattern)) {
		return undefined;
	}

	if (pattern.type === 'AssignmentPattern') {
		return patternPath(pattern.left, id);
	}

	if (pattern.type === 'ObjectPattern') {
		for (const field of nodes(pattern.properties)) {
			const key = keyOf(field.key, Boolean(field.computed));

			const tail = patternPath(field.value, id);

			if (key !== undefined && tail) {
				return [key, ...tail];
			}
		}
	}

	return undefined;
}

class Analysis {
	constructor(
		private readonly files: ReadonlyMap<string, Parsed>,
		private readonly known: ReadonlyMap<string, number>,
	) {}

	private module(file: Parsed, specifier: unknown): Parsed | undefined {
		const name = keyOf(specifier);

		if (!name) {
			return undefined;
		}

		const path = name.startsWith('.')
			? posix.normalize(posix.join(posix.dirname(file.path), name))
			: name.replace(/^@getstrata\/(core|bootstrap)\//, 'src/$1/');

		const stem = path.replace(/\.[cm]?js$/, '');

		return [path, `${stem}.ts`, `${stem}.tsx`, `${stem}/index.ts`]
			.map((candidate) => this.files.get(candidate))
			.find(Boolean);
	}

	private exported(file: Parsed, name: string, seen: Set<AstNode>): Value | undefined {
		for (const statement of nodes(file.ast.body)) {
			if (seen.has(statement)) {
				continue;
			}

			if (statement.type === 'ExportDefaultDeclaration' && name === 'default') {
				return this.resolve(statement.declaration, file, seen);
			}

			if (statement.type === 'ExportNamedDeclaration') {
				const declaration = statement.declaration;

				if (astNode(declaration) && keyOf(declaration.id) === name) {
					return this.resolve(declaration, file, seen);
				}

				if (astNode(declaration)) {
					const id = nodes(declaration.declarations).find((item) => keyOf(item.id) === name)?.id;

					if (id) {
						return this.resolve(id, file, seen);
					}
				}

				const alias = nodes(statement.specifiers).find((item) => keyOf(item.exported) === name);

				if (alias) {
					const original = keyOf(alias.local);

					if (!statement.source) {
						return this.resolve(alias.local, file, seen);
					}

					if (processModule(statement.source)) {
						return original === undefined
							? undefined
							: this.property('process module', original, seen);
					}

					const source = this.module(file, statement.source);

					return source && original
						? this.exported(source, original, new Set([...seen, statement]))
						: undefined;
				}
			}

			if (statement.type === 'ExportAllDeclaration') {
				if (processModule(statement.source)) {
					const value = statement.exported
						? keyOf(statement.exported) === name
							? 'process module'
							: undefined
						: this.property('process module', name, seen);

					if (value) {
						return value;
					}

					continue;
				}

				const source = this.module(file, statement.source);

				if (source && keyOf(statement.exported) === name) {
					return { namespace: source };
				}

				if (source && !statement.exported && name !== 'default') {
					const value = this.exported(source, name, new Set([...seen, statement]));

					if (value) {
						return value;
					}
				}
			}
		}

		return undefined;
	}

	private property(value: Value | undefined, key: string, seen: Set<AstNode>): Value | undefined {
		if (typeof value === 'string') {
			if (value === 'globalThis' && (key === 'process' || key === 'Bun' || key === 'Reflect')) {
				return key;
			}

			if (environmentProperty(value, key)) {
				return 'environment';
			}

			if (value === 'process module' && key === 'default') {
				return 'process';
			}

			if (value === 'Reflect' && key === 'getOwnPropertyDescriptor') {
				return 'getOwnPropertyDescriptor';
			}

			return value === 'Reflect' && key === 'get' ? 'Reflect.get' : undefined;
		}

		if (!value) {
			return undefined;
		}

		if ('namespace' in value) {
			return this.exported(value.namespace, key, seen);
		}

		if ('external' in value) {
			return value.external === 'Object' && key === 'getOwnPropertyDescriptor'
				? 'getOwnPropertyDescriptor'
				: { external: `${value.external}.${key}` };
		}

		const { node, file } = value;

		const entries = this.copyEntries(node, file, seen);

		if (entries) {
			// The last entry that supplies the key wins; a spread supplies what its source has.
			for (const entry of entries.toReversed()) {
				if (entry.type === 'SpreadElement') {
					const copied = this.property(this.resolve(entry.argument, file, seen), key, seen);

					if (copied !== undefined) {
						return copied;
					}
				} else if (keyOf(entry.key, Boolean(entry.computed)) === key) {
					return this.resolve(entry.value, file, seen);
				}
			}

			return undefined;
		}

		if (isClass(node) && !seen.has(node) && astNode(node.body)) {
			const member = nodes(node.body.body).find(
				(item) => item.static && keyOf(item.key, Boolean(item.computed)) === key,
			);

			return member
				? this.resolve(member.value, file, seen)
				: this.property(this.resolve(node.superClass, file, seen), key, new Set([...seen, node]));
		}

		return undefined;
	}

	/**
	 * The entries of an object literal, or of `Object.assign(target, ...sources)` as spreads
	 * of each argument in order; undefined for any other node.
	 */
	private copyEntries(node: AstNode, file: Parsed, seen: Set<AstNode>): AstNode[] | undefined {
		if (node.type === 'ObjectExpression') {
			return nodes(node.properties);
		}

		if (node.type !== 'CallExpression' || seen.has(node)) {
			return undefined;
		}

		const callee = this.resolve(node.callee, file, new Set([...seen, node]));

		return typeof callee === 'object' && 'external' in callee && callee.external === 'Object.assign'
			? nodes(node.arguments).map((argument) =>
					argument.type === 'SpreadElement' ? argument : { type: 'SpreadElement', argument },
				)
			: undefined;
	}

	/**
	 * The object a copy took `key` from: `process` for `{ ...process }.env`. A key an entry
	 * names explicitly belongs to the copy itself, so `{ env: process.env }.env` is not a
	 * second read of the environment.
	 */
	owner(
		value: Value | undefined,
		key: string | undefined,
		seen = new Set<AstNode>(),
	): Value | undefined {
		if (key === undefined || !value || typeof value === 'string' || !('node' in value)) {
			return value;
		}

		const { node, file } = value;

		const entries = seen.has(node) ? undefined : this.copyEntries(node, file, seen);

		if (!entries) {
			return value;
		}

		const next = new Set([...seen, node]);

		for (const entry of entries.toReversed()) {
			if (entry.type !== 'SpreadElement') {
				if (keyOf(entry.key, Boolean(entry.computed)) === key) {
					return value;
				}

				continue;
			}

			const source = this.owner(this.resolve(entry.argument, file, next), key, next);

			if (this.property(source, key, next) !== undefined) {
				return source;
			}
		}

		return value;
	}

	private resolveIdentifier(node: AstNode, file: Parsed, seen: Set<AstNode>): Value | undefined {
		const binding = file.bindings.get(node);

		const definition = binding?.defs[0];

		const name = keyOf(node);

		if (!binding || !definition) {
			if (name === 'process' || name === 'globalThis' || name === 'Bun' || name === 'Reflect') {
				return name;
			}

			return name ? { external: name } : undefined;
		}

		const writes = binding.references.filter(
			(reference) => reference.isWrite() && (!reference.init || definition.type === 'Variable'),
		);

		const write =
			writes.findLast((reference) => reference.identifier.range[0] < Number(node.start)) ??
			writes.find((reference) => reference.init);

		if (write) {
			let value = this.resolve(write.writeExpr, file, seen);

			if (definition.type === 'Variable' && write.init) {
				for (const key of patternPath(definition.node.id, definition.name) ?? []) {
					value = this.property(value, key, seen);
				}
			}

			return value;
		}

		if (definition.type === 'FunctionName' || definition.type === 'ClassName') {
			return astNode(definition.node) ? { node: definition.node, file } : undefined;
		}

		if (definition.type === 'ImportBinding' && definition.parent.type === 'ImportDeclaration') {
			if (processModule(definition.parent.source)) {
				if (definition.node.type === 'ImportNamespaceSpecifier') {
					return 'process module';
				}

				const imported =
					definition.node.type === 'ImportSpecifier' ? keyOf(definition.node.imported) : 'default';

				return imported === undefined ? undefined : this.property('process module', imported, seen);
			}

			const source = this.module(file, definition.parent.source);

			if (definition.node.type === 'ImportNamespaceSpecifier') {
				return source ? { namespace: source } : undefined;
			}

			const imported =
				definition.node.type === 'ImportSpecifier' ? keyOf(definition.node.imported) : 'default';

			if (imported) {
				return source ? this.exported(source, imported, seen) : { external: imported };
			}
		}

		return undefined;
	}

	private resolveReceiver(node: AstNode, file: Parsed, seen: Set<AstNode>): Value | undefined {
		let member: AstNode | undefined;

		for (let owner = file.parents.get(node); owner; owner = file.parents.get(owner)) {
			if (owner.type === 'MethodDefinition' || owner.type === 'PropertyDefinition') {
				member = owner;
			}

			if (isClass(owner)) {
				if (node.type === 'Super') {
					return this.resolve(owner.superClass, file, seen);
				}

				return member?.static ? { node: owner, file } : undefined;
			}
		}

		return undefined;
	}

	resolve(expression: unknown, file: Parsed, previous = new Set<AstNode>()): Value | undefined {
		const node = unwrap(expression);

		if (!astNode(node) || previous.has(node)) {
			return undefined;
		}

		const seen = new Set([...previous, node]);

		switch (node.type) {
			case 'Identifier':
				return this.resolveIdentifier(node, file, seen);
			case 'MemberExpression': {
				const key = keyOf(node.property, Boolean(node.computed));

				return key === undefined
					? undefined
					: this.property(this.resolve(node.object, file, seen), key, seen);
			}
			case 'MetaProperty':
				return keyOf(node.meta) === 'import' && keyOf(node.property) === 'meta'
					? 'import.meta'
					: undefined;
			case 'ThisExpression':
			case 'Super':
				return this.resolveReceiver(node, file, seen);
			case 'SequenceExpression':
				return this.resolve(nodes(node.expressions).at(-1), file, seen);
			case 'AwaitExpression': {
				const argument = unwrap(node.argument);

				return astNode(argument) &&
					argument.type === 'ImportExpression' &&
					processModule(argument.source)
					? 'process module'
					: { node, file };
			}
			case 'CallExpression': {
				const [target, key] = nodes(node.arguments);

				const callee = this.resolve(node.callee, file, seen);

				if (
					typeof callee === 'object' &&
					'external' in callee &&
					callee.external === 'require' &&
					processModule(target)
				) {
					return 'process';
				}

				if (
					typeof callee === 'object' &&
					'external' in callee &&
					callee.external === 'Object.assign'
				) {
					return { node, file };
				}

				const name = keyOf(key, true);

				return name !== undefined && callee === 'Reflect.get'
					? this.property(this.resolve(target, file, seen), name, seen)
					: undefined;
			}
			default:
				return { node, file };
		}
	}

	private destructuresEnvironment(pattern: unknown, value: Value | undefined): boolean {
		if (!astNode(pattern) || pattern.type !== 'ObjectPattern') {
			return false;
		}

		return nodes(pattern.properties).some((field) => {
			const key = keyOf(field.key, Boolean(field.computed));

			if (key === undefined) {
				return false;
			}

			const selected = this.property(value, key, new Set());

			return (
				environmentProperty(this.owner(value, key), key) ||
				this.destructuresEnvironment(field.value, selected)
			);
		});
	}

	private readsDefault(value: unknown, file: Parsed, seen: Set<AstNode>): boolean {
		const node = unwrap(value);

		return (
			this.resolve(node, file, seen) === 'environment' ||
			(astNode(node) && node.type === 'CallExpression' && this.usesDefault(node, file, seen))
		);
	}

	private nestedDefault(pattern: AstNode, file: Parsed, seen: Set<AstNode>): boolean {
		if (pattern.type === 'AssignmentPattern') {
			return (
				this.readsDefault(pattern.right, file, seen) ||
				(astNode(pattern.left) && this.nestedDefault(pattern.left, file, seen))
			);
		}

		return (
			pattern.type === 'ObjectPattern' &&
			nodes(pattern.properties).some(
				(field) => astNode(field.value) && this.nestedDefault(field.value, file, seen),
			)
		);
	}

	positions(value: Value | undefined, seen = new Set<AstNode>()): number[] {
		if (!value || typeof value === 'string' || 'namespace' in value) {
			return [];
		}

		if ('external' in value) {
			const position = this.known.get(value.external);

			return position === undefined ? [] : [position];
		}

		const { node, file } = value;

		if (seen.has(node)) {
			return [];
		}

		const next = new Set([...seen, node]);

		if (isClass(node) && astNode(node.body)) {
			const constructorMethod = nodes(node.body.body).find((item) => item.kind === 'constructor');

			return constructorMethod
				? this.positions(this.resolve(constructorMethod.value, file), next)
				: this.positions(this.resolve(node.superClass, file), next);
		}

		return nodes(node.params).flatMap((param, index) => {
			const target = param.type === 'TSParameterProperty' ? param.parameter : param;

			return astNode(target) &&
				target.type === 'AssignmentPattern' &&
				this.nestedDefault(target, file, next)
				? [index]
				: [];
		});
	}

	private usesDefault(node: AstNode, file: Parsed, seen = new Set<AstNode>()): boolean {
		const args = nodes(node.arguments);

		return (
			!args.some((arg) => arg.type === 'SpreadElement') &&
			this.positions(this.resolve(node.callee, file), seen).some((position) =>
				argumentOmitted(args, position, file),
			)
		);
	}

	count(file: Parsed): number {
		let count = 0;

		walk(file.ast, (node) => {
			if (node.type === 'MemberExpression') {
				const key = keyOf(node.property, Boolean(node.computed));

				if (environmentProperty(this.owner(this.resolve(node.object, file), key), key)) {
					count++;
				}
			}

			if (node.type === 'CallExpression') {
				const callee = this.resolve(node.callee, file);

				const [target, key] = nodes(node.arguments);

				const name = keyOf(key, true);

				if (
					(callee === 'Reflect.get' || callee === 'getOwnPropertyDescriptor') &&
					environmentProperty(this.owner(this.resolve(target, file), name), name)
				) {
					count++;
				}
			}

			// `import { env } from 'node:process'`, `export { env } from 'node:process'` and
			// `export * from 'node:process'` each hand out the environment once.
			if (
				((node.type === 'ImportSpecifier' || node.type === 'ExportSpecifier') &&
					keyOf(node.type === 'ImportSpecifier' ? node.imported : node.local) === 'env' &&
					processModule(file.parents.get(node)?.source)) ||
				(node.type === 'ExportAllDeclaration' && !node.exported && processModule(node.source))
			) {
				count++;
			}

			if (
				(node.type === 'VariableDeclarator' &&
					this.destructuresEnvironment(node.id, this.resolve(node.init, file))) ||
				(node.type === 'AssignmentExpression' &&
					this.destructuresEnvironment(node.left, this.resolve(node.right, file)))
			) {
				count++;
			}

			if (
				(node.type === 'CallExpression' || node.type === 'NewExpression') &&
				this.usesDefault(node, file)
			) {
				count++;
			}
		});

		return count;
	}
}

/** A named helper's first parameter with an ambient default. */
export function ambientDefaultHelpers(
	source: string,
	filePath = 'source.ts',
	known: ReadonlyMap<string, number> = new Map(),
): Map<string, number> {
	const file = parse(source, filePath);

	const analysis = new Analysis(new Map(), known);

	const helpers = new Map<string, number>();

	walk(file.ast, (node) => {
		const name = keyOf(node.id);

		if (!name) {
			return;
		}

		const value = analysis.resolve(node.type === 'VariableDeclarator' ? node.init : node, file);

		const position = analysis.positions(value)[0];

		if (position !== undefined) {
			helpers.set(name, position);
		}
	});

	return helpers;
}

export function countAmbientEnvReads(
	source: string,
	filePath = 'source.ts',
	known: ReadonlyMap<string, number> = new Map(),
): number {
	const file = parse(source, filePath);

	return new Analysis(new Map(), known).count(file);
}

export function countSources(sources: ReadonlyMap<string, string>): Array<[string, number]> {
	const files = new Map(
		[...sources].map(([path, source]) => [
			posix.normalize(path),
			parse(source, posix.normalize(path)),
		]),
	);

	const analysis = new Analysis(files, new Map());

	return [...files].flatMap(([path, file]) => {
		const count = analysis.count(file);

		return count ? [[path, count]] : [];
	});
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
