import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '../..');

type Conditions = { bun?: string; types?: string };

async function exportsOf(dir: string): Promise<[string, Conditions][]> {
	const manifest = (await Bun.file(join(root, 'packages', dir, 'package.json')).json()) as {
		exports: Record<string, Conditions | string>;
	};

	return Object.entries(manifest.exports).flatMap(([subpath, conditions]) =>
		typeof conditions === 'string' || subpath.endsWith('.json') ? [] : [[subpath, conditions]],
	);
}

async function sourcePaths(): Promise<Record<string, string[]>> {
	const tsconfig = Bun.JSONC.parse(await Bun.file(join(root, 'tsconfig.json')).text()) as {
		compilerOptions: { paths: Record<string, string[]> };
	};

	return tsconfig.compilerOptions.paths;
}

/** The file a typecheck path resolves to, the way TypeScript tries a path target. */
function resolveSource(paths: Record<string, string[]>, specifier: string): string | undefined {
	const exact = paths[specifier]?.[0];

	const wildcard = Object.entries(paths).find(
		([pattern]) => pattern.endsWith('/*') && specifier.startsWith(pattern.slice(0, -1)),
	);

	const target =
		exact ?? wildcard?.[1][0]?.replace('*', specifier.slice((wildcard?.[0].length ?? 1) - 1));

	return target === undefined
		? undefined
		: [target, `${target}.ts`, `${target}/index.ts`].find(
				(candidate) => candidate.endsWith('.ts') && existsSync(join(root, candidate)),
			);
}

// The repository typechecks every package from source. An export without a source path
// resolves through the package's `types` condition to dist/, which is absent or stale in a
// checkout that has not just built the packages.
describe('every package export typechecks from source', () => {
	for (const [name, dir] of [
		['@getstrata/core', 'strata-core'],
		['@getstrata/bootstrap', 'strata-bootstrap'],
		['@getstrata/cli', 'strata-cli'],
	] as const) {
		test(name, async () => {
			const paths = await sourcePaths();

			const entries = await exportsOf(dir);

			expect(entries.length).toBeGreaterThan(0);
			for (const [subpath] of entries) {
				const specifier = subpath === '.' ? name : `${name}/${subpath.slice(2)}`;

				expect(resolveSource(paths, specifier), specifier).toBeDefined();
			}
		});
	}

	test('each CLI path is the source file its bun condition loads', async () => {
		const paths = await sourcePaths();

		for (const [subpath, conditions] of await exportsOf('strata-cli')) {
			const specifier = subpath === '.' ? '@getstrata/cli' : `@getstrata/cli/${subpath.slice(2)}`;

			expect(conditions.bun, specifier).toBeDefined();
			expect(paths[specifier], specifier).toEqual([
				`./packages/strata-cli/${conditions.bun?.slice(2)}`,
			]);
		}
	});
});
