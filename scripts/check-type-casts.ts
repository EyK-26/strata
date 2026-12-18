#!/usr/bin/env bun
/**
 * CI gate: ratchets on type casts in framework source.
 * A double cast (`as unknown as`) tells the compiler to stop checking; a single-step
 * cast (`as T`, `<T>value`) narrows or widens a value the compiler could not prove.
 * Each new one needs a typed alternative or an explicit bump of its limit below.
 * Each limit must equal the current count, so removing a cast also lowers the limit.
 */
import { parseForESLint } from 'eslint-parser-oxc';

import {
	isTypeScriptSource,
	PUBLISHED_SOURCE_SCOPES,
	publishedSourceFiles,
	type PublishedSourceId,
} from './source-gate-scope.ts';

/** Exact number of `as unknown as` casts allowed under src/. */
export const DOUBLE_CAST_LIMIT = 1;

/**
 * Exact number of single-step casts allowed under src/. `as const` is not a cast,
 * and a double cast counts once, under DOUBLE_CAST_LIMIT.
 */
export const SINGLE_CAST_LIMIT = 83;

type CastCounts = Readonly<{ double: number; single: number }>;

/** Exact measured counts for the two published source graphs. */
const PUBLISHED_CAST_LIMITS: Readonly<Record<PublishedSourceId, CastCounts | null>> = {
	cli: { double: 0, single: 8 },
	starter: { double: 1, single: 12 },
};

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
export function countCastAssertions(source: string, filePath = 'source.ts'): CastCounts {
	const { ast } = parseForESLint(source, { filePath, sourceType: 'module' });

	let double = 0;

	let single = 0;

	const visit = (node: AstNode, parent: AstNode | undefined): void => {
		if (CAST_NODES.has(node.type) && !isConstAssertion(node)) {
			const inner = isAstNode(node.expression) ? node.expression : undefined;

			if (isUnknownCast(inner)) {
				double += 1;
			} else if (!isDoubleCastPart(node, parent)) {
				single += 1;
			}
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

	return { double, single };
}

export function countSingleCasts(source: string, filePath = 'source.ts'): number {
	return countCastAssertions(source, filePath).single;
}

function checkRatchet(
	count: number,
	limit: number,
	label: string,
	constant: string,
	advice: string,
	scope = 'src',
): string[] {
	if (count > limit) {
		return [
			`Found ${count} ${label} in ${scope} (limit ${limit}). ${advice}; ` +
				`raise ${constant} in scripts/check-type-casts.ts only with a documented reason.`,
		];
	}

	if (count < limit) {
		return [
			`Found ${count} ${label} in ${scope}, below the limit of ${limit}. ` +
				`Lower ${constant} in scripts/check-type-casts.ts to ${count}.`,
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

type CastReport = {
	totals: CastCounts;
	doubles: Array<[string, number]>;
	singles: Array<[string, number]>;
};

async function measureCasts(
	files: readonly string[],
	legacyDoubleCount = false,
): Promise<CastReport> {
	const doubles: CastReport['doubles'] = [];

	const singles: CastReport['singles'] = [];

	let doubleTotal = 0;

	let singleTotal = 0;

	for (const file of files) {
		const source = await Bun.file(file).text();

		const counts = countCastAssertions(source, file);

		const double = legacyDoubleCount ? countDoubleCasts(source) : counts.double;

		if (double) {
			doubles.push([file, double]);
		}

		if (counts.single) {
			singles.push([file, counts.single]);
		}

		doubleTotal += double;
		singleTotal += counts.single;
	}

	return { totals: { double: doubleTotal, single: singleTotal }, doubles, singles };
}

function reportCastFailures(failures: readonly string[], files: CastReport['doubles']): boolean {
	if (!failures.length) {
		return false;
	}

	console.error(failures.join('\n'));

	for (const [file, count] of [...files].sort((a, b) => b[1] - a[1]).slice(0, 20)) {
		console.error(`  ${count}  ${file}`);
	}

	return true;
}

if (import.meta.main) {
	const args = process.argv.slice(2);

	const report = args.length === 1 && args[0] === '--report-baselines';

	if (args.length && !report) {
		throw new Error('Usage: bun scripts/check-type-casts.ts [--report-baselines]');
	}

	const cwd = process.cwd();

	const core = await measureCasts(Array.from(new Bun.Glob('src/**/*.ts').scanSync(cwd)), true);

	const sourceDoubleFailed = reportCastFailures(
		checkDoubleCastRatchet(core.totals.double, DOUBLE_CAST_LIMIT),
		core.doubles,
	);

	const sourceSingleFailed = reportCastFailures(
		checkSingleCastRatchet(core.totals.single, SINGLE_CAST_LIMIT),
		core.singles,
	);

	let failed = sourceDoubleFailed || sourceSingleFailed;

	console.log(`Double casts in src: ${core.totals.double} (limit ${DOUBLE_CAST_LIMIT}).`);
	console.log(`Single-step casts in src: ${core.totals.single} (limit ${SINGLE_CAST_LIMIT}).`);

	const candidates: Partial<Record<PublishedSourceId, CastCounts>> = {};

	for (const scope of PUBLISHED_SOURCE_SCOPES) {
		const files = publishedSourceFiles(scope, cwd).filter(isTypeScriptSource);

		if (!files.length) {
			console.error(`${scope.label} cast gate found no published TypeScript source files.`);
			failed = true;
			continue;
		}

		const measured = await measureCasts(files);

		const limits = PUBLISHED_CAST_LIMITS[scope.id];

		candidates[scope.id] = measured.totals;
		const limitText = limits ? ` (limits ${limits.double} double, ${limits.single} single)` : '';

		console.log(
			`${scope.label} casts: ${measured.totals.double} double, ${measured.totals.single} single ` +
				`across ${files.length} files${limitText}.`,
		);

		if (report) {
			continue;
		}

		if (!limits) {
			console.error(`${scope.label} cast baseline is missing. Measure it with --report-baselines.`);
			failed = true;
			continue;
		}

		const doubleFailed = reportCastFailures(
			checkRatchet(
				measured.totals.double,
				limits.double,
				'double casts',
				`PUBLISHED_CAST_LIMITS.${scope.id}.double`,
				'Type the value instead',
				scope.label,
			),
			measured.doubles,
		);

		const singleFailed = reportCastFailures(
			checkRatchet(
				measured.totals.single,
				limits.single,
				'single-step casts',
				`PUBLISHED_CAST_LIMITS.${scope.id}.single`,
				'Narrow the value with a guard instead',
				scope.label,
			),
			measured.singles,
		);

		failed ||= doubleFailed || singleFailed;
	}

	if (report) {
		console.log(`PUBLISHED_CAST_LIMITS = ${JSON.stringify(candidates, null, '\t')}`);
	}

	if (failed) {
		process.exitCode = 1;
	}
}
