#!/usr/bin/env bun
/**
 * CI gate: ratchets on ambient environment reads in framework source.
 *
 * Framework code should read settings from the environment snapshot the application booted
 * with, passed in by its caller. A `process.env` read, or a zero-argument call that falls back
 * to `process.env`, reads the live process instead: generated-app defaults are missing there,
 * a test that passes `environment` is ignored, and two reads of one setting can disagree.
 * The limit must equal the current count, so removing a read also lowers the limit.
 */
import { parseForESLint } from 'eslint-parser-oxc';

/** Exact number of ambient environment reads allowed under src/core and src/bootstrap. */
export const AMBIENT_ENV_LIMIT = 81;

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

function isProcessEnv(node: unknown): boolean {
	return (
		isAstNode(node) &&
		node.type === 'MemberExpression' &&
		named(node.object, 'process') &&
		named(node.property, 'env')
	);
}

function walk(source: string, filePath: string, visit: (node: AstNode) => void): void {
	const { ast } = parseForESLint(source, { filePath, sourceType: 'module' });

	const step = (node: AstNode): void => {
		visit(node);

		for (const [key, value] of Object.entries(node)) {
			if (key === 'parent') {
				continue;
			}

			for (const child of Array.isArray(value) ? value : [value]) {
				if (isAstNode(child)) {
					step(child);
				}
			}
		}
	};

	if (isAstNode(ast)) {
		step(ast);
	}
}

/** The name and parameters of a function declaration, or of a function assigned to a const. */
function namedFunction(node: AstNode): { name: string; params: unknown[] } | undefined {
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
export function ambientDefaultHelpers(source: string, filePath = 'source.ts'): Map<string, number> {
	const helpers = new Map<string, number>();

	walk(source, filePath, (node) => {
		const fn = namedFunction(node);

		const position =
			fn?.params.findIndex(
				(param) =>
					isAstNode(param) && param.type === 'AssignmentPattern' && isProcessEnv(param.right),
			) ?? -1;

		if (fn !== undefined && position >= 0) {
			helpers.set(fn.name, position);
		}
	});

	return helpers;
}

/**
 * Counts `process.env` reads, and calls that leave out an argument the callee defaults to
 * `process.env`.
 */
export function countAmbientEnvReads(
	source: string,
	filePath = 'source.ts',
	helpers: ReadonlyMap<string, number> = ambientDefaultHelpers(source, filePath),
): number {
	let count = 0;

	walk(source, filePath, (node) => {
		if (isProcessEnv(node)) {
			count += 1;
		}

		if (
			node.type === 'CallExpression' &&
			isAstNode(node.callee) &&
			node.callee.type === 'Identifier' &&
			Array.isArray(node.arguments) &&
			!node.arguments.some((argument) => isAstNode(argument) && argument.type === 'SpreadElement')
		) {
			const position = helpers.get(String(node.callee.name));

			if (position !== undefined && node.arguments.length <= position) {
				count += 1;
			}
		}
	});

	return count;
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

	const helpers = new Map<string, number>();

	for (const [path, source] of sources) {
		for (const [name, position] of ambientDefaultHelpers(source, path)) {
			helpers.set(name, Math.min(position, helpers.get(name) ?? position));
		}
	}

	const perFile: Array<[string, number]> = [];

	for (const [path, source] of sources) {
		const count = countAmbientEnvReads(source, path, helpers);

		if (count > 0) {
			perFile.push([path, count]);
		}
	}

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
