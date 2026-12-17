#!/usr/bin/env bun
/**
 * List the unit and integration tests that reach a changed file through imports, so a change
 * is checked against every suite that exercises it before CI runs the whole set.
 *
 *   bun scripts/related-tests.ts [base]         list tests affected since `base` (origin/main)
 *   bun scripts/related-tests.ts [base] --run   run isolated unit and integration suites
 *   bun scripts/related-tests.ts --redis [--run] list or run the integration suites that use the
 *                                                Redis at REDIS_URL (CI runs them on the minimum
 *                                                supported Redis)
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

/**
 * Every importing file of each repository file. A source whose imports cannot be scanned is
 * reported in `unscanned`: its edges are unknown, so an empty selection would not be trusted.
 */
export function buildImporters(sources: Iterable<readonly [path: string, source: string]>): {
	importers: Map<string, Set<string>>;
	unscanned: string[];
} {
	const importers = new Map<string, Set<string>>();

	const unscanned: string[] = [];

	for (const [file, source] of sources) {
		let imports: { path: string }[];

		try {
			// The scanner rejects a shebang line, which every executable script starts with.
			imports = transpiler.scanImports(source.replace(/^#!.*/, ''));
		} catch {
			unscanned.push(relative(repository, file));
			continue;
		}

		for (const { path: specifier } of imports) {
			const target = resolveSpecifier(file, specifier);

			if (target !== undefined) {
				importers.set(target, (importers.get(target) ?? new Set()).add(file));
			}
		}
	}

	return { importers, unscanned };
}

async function repositorySources(): Promise<Array<[string, string]>> {
	const sources: Array<[string, string]> = [];

	for (const root of SOURCE_ROOTS) {
		for await (const path of new Bun.Glob('**/*.ts').scan(join(repository, root))) {
			if (!path.includes('node_modules/') && !path.includes('/dist/')) {
				const file = join(repository, root, path);

				sources.push([file, readFileSync(file, 'utf8')]);
			}
		}
	}

	return sources;
}

/**
 * A suite that reads the Redis fixture URL from its environment or gates on the Redis fixture
 * helpers. Suites that only clear or forward REDIS_URL (`REDIS_URL: ''`, key lists) do not match.
 */
const REDIS_FIXTURE_USE =
	/\benv(?:\.REDIS_URL|\[['"]REDIS_URL['"]\])(?!\w)|\bredis(?:Test|Reachable)\b/;

/** Integration suites that connect to the Redis at REDIS_URL, sorted. */
export function redisSuites(sources: Iterable<readonly [path: string, source: string]>): string[] {
	return [...sources]
		.filter(([file, source]) => {
			const path = relative(repository, file);

			return /^tests\/integration\/.*\.test\.ts$/.test(path) && REDIS_FIXTURE_USE.test(source);
		})
		.map(([file]) => relative(repository, file))
		.sort();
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

export type GitRunner = (args: readonly string[]) => {
	exitCode: number;
	stdout: string;
	stderr: string;
};

const runGit: GitRunner = (args) => {
	const result = Bun.spawnSync(['git', ...args], { cwd: repository });

	return {
		exitCode: result.exitCode,
		stdout: result.stdout.toString(),
		stderr: result.stderr.toString(),
	};
};

/**
 * Files changed since `base`, uncommitted or untracked. A git failure, an unknown base
 * included, throws: an empty list must mean nothing changed, not that git could not tell.
 */
export function changedFiles(base: string, git: GitRunner = runGit): string[] {
	const lines = (...args: string[]) => {
		const result = git(args);

		if (result.exitCode !== 0) {
			throw new Error(
				`git ${args.join(' ')} failed (exit ${result.exitCode}): ${result.stderr.trim()}`,
			);
		}

		return result.stdout.split('\n');
	};

	if (git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`]).exitCode !== 0) {
		throw new Error(
			`Unknown comparison base "${base}". Fetch it (git fetch origin main) or pass another base.`,
		);
	}

	return [
		...new Set([
			...lines('diff', '--name-only', `${base}...HEAD`),
			...lines('diff', '--name-only', 'HEAD'),
			...lines('ls-files', '--others', '--exclude-standard'),
		]),
	]
		.filter((file) => file.endsWith('.ts'))
		.map((file) => join(repository, file))
		.filter((file) => existsSync(file));
}

/** Isolate every suite and prepare a database only for the integration process. */
export async function runRelatedTests(
	tests: readonly string[],
	env: NodeJS.ProcessEnv,
	prepare: (env: NodeJS.ProcessEnv) => Promise<NodeJS.ProcessEnv>,
	run: (args: string[], env: NodeJS.ProcessEnv) => number,
): Promise<number> {
	const unit = tests.filter((file) => file.startsWith('tests/unit/'));

	const integration = tests.filter((file) => file.startsWith('tests/integration/'));

	if (unit.length) {
		const code = run(['test', '--isolate', ...unit], {
			...env,
			SKIP_FIXTURE_TEST_BOOTSTRAP: '1',
		});

		if (code !== 0) {
			return code;
		}
	}

	if (!integration.length) {
		return 0;
	}

	const prepared = await prepare(env);

	if (prepared.SKIP_FIXTURE_TEST_BOOTSTRAP !== '1') {
		throw new Error('Related integration tests need a reachable PostgreSQL test fixture.');
	}

	return run(['test', '--isolate', ...integration], prepared);
}

if (import.meta.main) {
	const args = Bun.argv.slice(2);

	const base = args.find((arg) => !arg.startsWith('--')) ?? 'origin/main';

	const sources = await repositorySources();

	let tests: string[];

	if (args.includes('--redis')) {
		tests = redisSuites(sources);

		if (tests.length === 0) {
			console.error('No integration suite uses the Redis at REDIS_URL.');
			process.exit(1);
		}
	} else {
		const changed = changedFiles(base);

		const { importers, unscanned } = buildImporters(sources);

		if (unscanned.length > 0) {
			console.error(`Could not scan the imports of:\n  ${unscanned.join('\n  ')}`);
			process.exit(1);
		}

		tests = affectedTests(changed, importers);

		if (tests.length === 0) {
			console.error(
				`No unit, CLI or integration test imports the ${changed.length} TypeScript files changed since ${base}.`,
			);
		}
	}

	if (!args.includes('--run')) {
		console.log(tests.join('\n'));
		process.exit(0);
	}

	const { prepareTestWorkerEnvironment } = await import('./test-workers');

	const result = await runRelatedTests(
		tests,
		process.env,
		prepareTestWorkerEnvironment,
		(argv, env) =>
			Bun.spawnSync([process.execPath, ...argv], {
				cwd: repository,
				env,
				stdio: ['inherit', 'inherit', 'inherit'],
			}).exitCode,
	);

	process.exit(result);
}
