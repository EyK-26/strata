#!/usr/bin/env bun
/**
 * CI gate: ratchet on `as unknown as` double casts in framework source.
 * A double cast tells the compiler to stop checking. Each new one needs a typed
 * alternative or an explicit bump of the limit below.
 * The limit must equal the current count, so removing a cast also lowers the limit.
 */

/** Exact number of `as unknown as` casts allowed under src/. */
export const DOUBLE_CAST_LIMIT = 42;

const DOUBLE_CAST = /\bas\s+unknown\s+as\b/g;

export function countDoubleCasts(source: string): number {
	return source.match(DOUBLE_CAST)?.length ?? 0;
}

export function checkDoubleCastRatchet(count: number, limit: number): string[] {
	if (count > limit) {
		return [
			`Found ${count} \`as unknown as\` casts in src (limit ${limit}). Type the value instead; raise DOUBLE_CAST_LIMIT in scripts/check-type-casts.ts only with a documented reason.`,
		];
	}

	if (count < limit) {
		return [
			`Found ${count} \`as unknown as\` casts in src, below the limit of ${limit}. Lower DOUBLE_CAST_LIMIT in scripts/check-type-casts.ts to ${count}.`,
		];
	}

	return [];
}

if (import.meta.main) {
	const perFile: Array<[string, number]> = [];

	for await (const path of new Bun.Glob('src/**/*.ts').scan('.')) {
		const count = countDoubleCasts(await Bun.file(path).text());

		if (count > 0) {
			perFile.push([path, count]);
		}
	}

	const total = perFile.reduce((sum, [, count]) => sum + count, 0);
	const failures = checkDoubleCastRatchet(total, DOUBLE_CAST_LIMIT);

	if (failures.length > 0) {
		console.error(failures.join('\n'));
		for (const [path, count] of perFile.sort((a, b) => b[1] - a[1])) {
			console.error(`  ${count}  ${path}`);
		}
		process.exit(1);
	}

	console.log(`Double casts in src: ${total} (limit ${DOUBLE_CAST_LIMIT}).`);
}
