#!/usr/bin/env bun
/**
 * CI gate: ratchets on type casts in framework source.
 * A double cast (`as unknown as`) tells the compiler to stop checking; a single-step
 * cast (`as T`, `<T>value`) narrows or widens a value the compiler could not prove.
 * Each new one needs a typed alternative or an explicit bump of its limit below.
 * Each limit must equal the current count, so removing a cast also lowers the limit.
 */
import { parseForESLint } from 'eslint-parser-oxc';

/** Exact number of `as unknown as` casts allowed under src/. */
export const DOUBLE_CAST_LIMIT = 1;

/**
 * Exact number of single-step casts allowed under src/. `as const` is not a cast,
 * and a double cast counts once, under DOUBLE_CAST_LIMIT.
 */
export const SINGLE_CAST_LIMIT = 365;

const DOUBLE_CAST = /\bas\s+unknown\s+as\b/g;

export function countDoubleCasts(source: string): number {
	return source.match(DOUBLE_CAST)?.length ?? 0;
}

type AstNode = { type: string; [key: string]: unknown };

const CAST_NODES = new Set(['TSAsExpression', 'TSTypeAssertion']);

function isAstNode(value: unknown): value is AstNode {
	return (
		typeof value === 'object' && value !== null && typeof Reflect.get(value, 'type') === 'string'
	);
}

function castType(node: AstNode): AstNode | undefined {
	const type = node.typeAnnotation;

	return isAstNode(type) ? type : undefined;
}

/** `as const` asserts literal types; it is not a cast. */
function isConstAssertion(node: AstNode): boolean {
	const type = castType(node);

	const name = type?.type === 'TSTypeReference' ? type.typeName : undefined;

	return isAstNode(name) && name.type === 'Identifier' && name.name === 'const';
}

function isUnknownCast(node: AstNode | undefined): boolean {
	return (
		node !== undefined && CAST_NODES.has(node.type) && castType(node)?.type === 'TSUnknownKeyword'
	);
}

/** Either half of `x as unknown as T`: double casts are counted by DOUBLE_CAST_LIMIT instead. */
function isDoubleCastPart(node: AstNode, parent: AstNode | undefined): boolean {
	const inner = isAstNode(node.expression) ? node.expression : undefined;

	return (
		isUnknownCast(inner) ||
		(isUnknownCast(node) && parent !== undefined && CAST_NODES.has(parent.type))
	);
}

/** Counts `as T` and `<T>value` casts, skipping `as const` and `as unknown as T`. */
export function countSingleCasts(source: string, filePath = 'source.ts'): number {
	const { ast } = parseForESLint(source, { filePath, sourceType: 'module' });

	let count = 0;

	const visit = (node: AstNode, parent: AstNode | undefined): void => {
		if (CAST_NODES.has(node.type) && !isConstAssertion(node) && !isDoubleCastPart(node, parent)) {
			count += 1;
		}

		for (const [key, value] of Object.entries(node)) {
			if (key === 'parent') {
				continue;
			}

			for (const child of Array.isArray(value) ? value : [value]) {
				if (isAstNode(child)) {
					visit(child, node);
				}
			}
		}
	};

	if (isAstNode(ast)) {
		visit(ast, undefined);
	}

	return count;
}

function checkRatchet(
	count: number,
	limit: number,
	label: string,
	constant: string,
	advice: string,
): string[] {
	if (count > limit) {
		return [
			`Found ${count} ${label} in src (limit ${limit}). ${advice}; raise ${constant} in scripts/check-type-casts.ts only with a documented reason.`,
		];
	}

	if (count < limit) {
		return [
			`Found ${count} ${label} in src, below the limit of ${limit}. Lower ${constant} in scripts/check-type-casts.ts to ${count}.`,
		];
	}

	return [];
}

export function checkDoubleCastRatchet(count: number, limit: number): string[] {
	return checkRatchet(
		count,
		limit,
		'`as unknown as` casts',
		'DOUBLE_CAST_LIMIT',
		'Type the value instead',
	);
}

export function checkSingleCastRatchet(count: number, limit: number): string[] {
	return checkRatchet(
		count,
		limit,
		'single-step casts',
		'SINGLE_CAST_LIMIT',
		'Type the value, or narrow it with a guard, instead',
	);
}

if (import.meta.main) {
	const doubles: Array<[string, number]> = [];

	const singles: Array<[string, number]> = [];

	for await (const path of new Bun.Glob('src/**/*.ts').scan('.')) {
		const source = await Bun.file(path).text();

		const double = countDoubleCasts(source);

		const single = countSingleCasts(source, path);

		if (double > 0) {
			doubles.push([path, double]);
		}

		if (single > 0) {
			singles.push([path, single]);
		}
	}

	const total = (perFile: Array<[string, number]>): number =>
		perFile.reduce((sum, [, count]) => sum + count, 0);

	const doubleTotal = total(doubles);

	const singleTotal = total(singles);

	let failed = false;

	for (const [failures, perFile] of [
		[checkDoubleCastRatchet(doubleTotal, DOUBLE_CAST_LIMIT), doubles],
		[checkSingleCastRatchet(singleTotal, SINGLE_CAST_LIMIT), singles],
	] as const) {
		if (failures.length > 0) {
			failed = true;
			console.error(failures.join('\n'));
			for (const [path, count] of [...perFile].sort((a, b) => b[1] - a[1]).slice(0, 20)) {
				console.error(`  ${count}  ${path}`);
			}
		}
	}

	if (failed) {
		process.exit(1);
	}

	console.log(`Double casts in src: ${doubleTotal} (limit ${DOUBLE_CAST_LIMIT}).`);
	console.log(`Single-step casts in src: ${singleTotal} (limit ${SINGLE_CAST_LIMIT}).`);
}
