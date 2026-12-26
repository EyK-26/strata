/**
 * The TypeScript samples of the guides, type-checked against an installed framework.
 *
 * A `ts` or `tsx` block is complete. A first line naming a path (`// src/...`, `// tests/...` or
 * `// resources/...`) writes it there, in a copy of a generated React application that has run
 * `make:resource Product --crud`, without its tests; the samples of one page share that copy. A `ts fragment` block
 * has only its framework imports checked.
 *
 * `bun scripts/docs-samples.ts <directory> [guide...]` checks all guides, or the ones named, in
 * an existing directory that has the framework installed.
 */
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');

const GENERATOR = join(ROOT, 'packages/create-strata/cli.ts');

export type Sample = {
	/** Where the sample says it lives, if it says. */
	readonly path: string | undefined;
	readonly extension: 'ts' | 'tsx';
	readonly fragment: boolean;
	readonly source: string;
};

const BLOCK =
	/^([ \t]*)(`{3,})(ts|tsx|typescript)([ \t]+fragment)?[ \t]*\n([\s\S]*?)^\1\2[ \t]*$/gm;

/** The TypeScript fenced blocks of a Markdown document. */
export function typeScriptSamples(markdown: string): Sample[] {
	return [...markdown.matchAll(BLOCK)].map(([, indent = '', , language, fragment, body = '']) => {
		const source = indent ? body.replaceAll(new RegExp(`^${indent}`, 'gm'), '') : body;

		return {
			path: /^\/\/ ((?:src|tests|resources)\/\S+\.tsx?)[ \t]*\n/.exec(source)?.[1],
			extension: language === 'tsx' ? 'tsx' : 'ts',
			fragment: fragment !== undefined,
			source,
		};
	});
}

/** The statements of a sample that import a Strata package. */
export function strataImports(sample: string): string[] {
	return [...sample.matchAll(/^[ \t]*import\s[^;]*?from\s+'@getstrata\/[^']*';/gm)].map(
		([line]) => line,
	);
}

/** The files a page's samples make, in as many trees as its repeated paths need. */
export function sampleTrees(page: string, samples: readonly Sample[]): Map<string, string>[] {
	const trees = [new Map<string, string>()];

	for (const [index, sample] of samples.entries()) {
		const { fragment, extension, source } = sample;

		const path = (!fragment && sample.path) || `src/docs/${page}_${index + 1}.${extension}`;

		const text = fragment
			? `${strataImports(source).join('\n')}\nexport {};\n`
			: sample.path
				? source
				: `${source}\nexport {};\n`;

		let tree = trees.at(-1) as Map<string, string>;

		if (tree.has(path)) {
			tree = new Map(tree);
			trees.push(tree);
		}

		tree.set(path, text);
	}

	return trees;
}

async function run(command: string[], cwd: string): Promise<{ ok: boolean; output: string }> {
	const child = Bun.spawn(command, { cwd, stdout: 'pipe', stderr: 'pipe', timeout: 120_000 });

	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);

	return { ok: code === 0, output: stdout + stderr };
}

/** What the generated application depends on and the consumer has not installed. */
async function missingDependencies(app: string, directory: string): Promise<string[]> {
	const { dependencies, devDependencies } = JSON.parse(
		await readFile(join(app, 'package.json'), 'utf8'),
	);

	return Object.entries<string>({ ...dependencies, ...devDependencies })
		.filter(([name]) => !existsSync(join(directory, 'node_modules', name)))
		.map(([name, range]) => `${name}@${range}`);
}

/**
 * Check every guide's samples in `directory`, which holds `node_modules` with the framework,
 * its peers, TypeScript and the React and Bun types.
 */
export async function docsSampleProblems(
	directory: string,
	only: readonly string[] = [],
): Promise<string[]> {
	const base = join(directory, 'docs-app');

	await rm(base, { recursive: true, force: true });

	const strata = join(directory, 'node_modules/.bin/strata');

	for (const [command, cwd] of [
		[[GENERATOR, base, '--frontend', 'react', '--no-docker', '--yes'], directory],
		[[strata, 'make:resource', 'Product', '--crud', '--fields=name:string,price:decimal'], base],
	] as const) {
		const made = await run([process.execPath, ...command], cwd);

		if (!made.ok) {
			return [`Could not generate the samples' application:\n${made.output}`];
		}
	}

	const missing = await missingDependencies(base, directory);

	if (missing.length > 0) {
		const added = await run([process.execPath, 'add', ...missing], directory);

		if (!added.ok) {
			return [`Could not install the samples' dependencies:\n${added.output}`];
		}
	}

	// Its tests name the generated routes, which a sample may replace.
	await rm(join(base, 'tests'), { recursive: true, force: true });

	const problems: string[] = [];

	let count = 0;

	const guides =
		only.length > 0 ? only : ['README.md', ...new Bun.Glob('docs/*.md').scanSync(ROOT)].sort();

	for (const guide of guides) {
		const samples = typeScriptSamples(await readFile(join(ROOT, guide), 'utf8'));

		const page = guide.replace(/\.md$/, '').replace(/\W+/g, '_');

		for (const [variant, files] of sampleTrees(page, samples).entries()) {
			if (files.size === 0) {
				continue;
			}

			const tree = join(directory, 'docs-trees', `${page}_${variant}`);

			await rm(tree, { recursive: true, force: true });
			await cp(base, tree, { recursive: true });

			for (const [file, source] of files) {
				await mkdir(dirname(join(tree, file)), { recursive: true });
				await writeFile(join(tree, file), source);
			}

			const compiled = await run(
				[join(directory, 'node_modules/.bin/tsc'), '-p', '.', '--pretty', 'false'],
				tree,
			);

			count += files.size;

			if (!compiled.ok) {
				problems.push(`Samples of ${guide} do not compile:\n${compiled.output}`);
			}
		}
	}

	if (problems.length === 0) {
		console.log(`${count} docs samples compile against the framework package.`);
	}

	return count > 0 ? problems : ['The guides have no TypeScript samples.'];
}

if (import.meta.main) {
	const directory = process.argv[2];

	if (!directory) {
		throw new Error('Usage: bun scripts/docs-samples.ts <directory with node_modules> [guide...]');
	}

	const problems = await docsSampleProblems(resolve(directory), process.argv.slice(3));

	if (problems.length > 0) {
		console.error(problems.join('\n\n'));
		process.exit(1);
	}
}
