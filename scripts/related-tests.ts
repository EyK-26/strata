#!/usr/bin/env bun
/**
 * List the unit and integration tests that reach a changed file through imports, so a change
 * is checked against every suite that exercises it before CI runs the whole set.
 *
 *   bun scripts/related-tests.ts [base]         list tests affected since `base` (origin/main)
 *   bun scripts/related-tests.ts [base] --run   run them: unit, then CLI isolated, then integration
 *
 * Changed files are the commits since `base` plus uncommitted and untracked files. A changed test
 * file counts as related to itself. Dynamic imports with a literal specifier count as edges.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const repository = join(import.meta.dir, '..');

const ALIASES: readonly (readonly [string, string])[] = Object.entries(
	(
		JSON.parse(readFileSync(join(repository, 'tsconfig.json'), 'utf8')) as {
			compilerOptions: { paths: Record<string, string[]> };
		}
	).compilerOptions.paths,
).map(([alias, [target = '']]) => [alias, target] as const);

const SOURCE_ROOTS = ['src', 'packages', 'tests', 'scripts'];

const transpiler = new Bun.Transpiler({ loader: 'ts' });

/** The repository file a specifier names, or undefined for packages and unknown paths. */
export function resolveSpecifier(from: string, specifier: string): string | undefined {
	let base: string | undefined;

	if (specifier.startsWith('.')) {
		base = resolve(dirname(from), specifier);
	} else {
		for (const [alias, target] of ALIASES) {
			if (alias.endsWith('/*') && specifier.startsWith(alias.slice(0, -1))) {
				base = join(repository, target.slice(0, -1), specifier.slice(alias.length - 1));
				break;
			}

			if (alias === specifier) {
				base = join(repository, target);
				break;
			}
		}
	}

	if (base === undefined) {
		return undefined;
	}

	return [base, `${base}.ts`, join(base, 'index.ts')].find(
		(candidate) => candidate.endsWith('.ts') && existsSync(candidate),
	);
}

/** Every importing file of each repository file, from a static scan of all TypeScript sources. */
async function reverseImports(): Promise<Map<string, Set<string>>> {
	const importers = new Map<string, Set<string>>();

	for (const root of SOURCE_ROOTS) {
		for await (const path of new Bun.Glob('**/*.ts').scan(join(repository, root))) {
			if (path.includes('node_modules/') || path.includes('/dist/')) {
				continue;
			}

			const file = join(repository, root, path);

			let imports: { path: string }[];

			try {
				imports = transpiler.scanImports(readFileSync(file, 'utf8'));
			} catch {
				continue;
			}

			for (const { path: specifier } of imports) {
				const target = resolveSpecifier(file, specifier);

				if (target !== undefined) {
					importers.set(target, (importers.get(target) ?? new Set()).add(file));
				}
			}
		}
	}

	return importers;
}

/** Test files that reach any of `changed` through the reverse import graph. */
export function affectedTests(
	changed: Iterable<string>,
	importers: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
	const seen = new Set<string>(changed);

	const queue = [...seen];

	for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
		for (const importer of importers.get(file) ?? []) {
			if (!seen.has(importer)) {
				seen.add(importer);
				queue.push(importer);
			}
		}
	}

	return [...seen]
		.map((file) => relative(repository, file))
		.filter((file) => /^tests\/(unit|integration)\/.*\.test\.ts$/.test(file))
		.sort();
}

function changedFiles(base: string): string[] {
	const git = (...args: string[]) =>
		Bun.spawnSync(['git', ...args], { cwd: repository })
			.stdout.toString()
			.split('\n');

	return [
		...new Set([
			...git('diff', '--name-only', `${base}...HEAD`),
			...git('diff', '--name-only', 'HEAD'),
			...git('ls-files', '--others', '--exclude-standard'),
		]),
	]
		.filter((file) => file.endsWith('.ts'))
		.map((file) => join(repository, file))
		.filter((file) => existsSync(file));
}

if (import.meta.main) {
	const args = Bun.argv.slice(2);

	const base = args.find((arg) => !arg.startsWith('--')) ?? 'origin/main';

	const tests = affectedTests(changedFiles(base), await reverseImports());

	if (!args.includes('--run')) {
		console.log(tests.join('\n'));
		process.exit(0);
	}

	const groups = [
		tests.filter((file) => file.startsWith('tests/unit/') && !file.startsWith('tests/unit/cli/')),
		tests.filter((file) => file.startsWith('tests/unit/cli/')),
		tests.filter((file) => file.startsWith('tests/integration/')),
	];

	let failed = false;

	for (const [index, group] of groups.entries()) {
		if (!group.length) {
			continue;
		}

		console.log(`\n# ${group.length} related ${['unit', 'CLI', 'integration'][index]} test files`);
		const run = Bun.spawnSync(['bun', 'test', ...(index === 1 ? ['--isolate'] : []), ...group], {
			cwd: repository,
			stdio: ['inherit', 'inherit', 'inherit'],
		});

		failed ||= run.exitCode !== 0;
	}

	process.exit(failed ? 1 : 0);
}
