/**
 * The browser build of the pages that hydrate. It needs the page files alone: no environment,
 * database or route. `strata build` writes it for production; development builds it in memory.
 */
import { mkdir, rm } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { dirname, join, relative, sep } from 'node:path';

import type { FunctionComponent } from 'react';

/** A page file, as the framework finds it under `resources/js/pages`. */
interface PageModule {
	readonly name: string;
	readonly file: string;
	readonly component: FunctionComponent<Record<string, unknown>>;
	readonly hydrate: boolean;
}

interface BuiltPage {
	readonly script: string;
	/** Every string in the page's own files that has the form of a route name. */
	readonly routes: readonly string[];
}

interface PageBuild {
	readonly hash: string;
	readonly pages: Readonly<Record<string, BuiltPage>>;
	readonly files: ReadonlyMap<string, Blob>;
	/** The same scripts compressed, as `strata build` writes them beside each. */
	readonly compressed: ReadonlyMap<string, Blob>;
}

const SOURCE = join('resources', 'js');

const OUTPUT = join('dist', 'pages');

const MANIFEST = 'manifest.json';

/**
 * The directory of the generated entries, which exist in memory alone. It lies in this package, so
 * that their import of `hydrate` resolves here: an application need not list the package.
 */
const ENTRIES = join(import.meta.dir, '.strata-entry');

const ASSET_IMPORT = /\.(?:css|scss|sass|less|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf)$/i;

const ROUTE_NAME = /(["'`])([A-Za-z][\w-]*(?:\.[\w-]+)*)\1/g;

/** What page code imports from the framework. */
const CLIENT = '@getstrata/framework/react';

/** A file name of its own for each page: no two page names give the same one. */
function entryName(page: string): string {
	return page.replaceAll('_', '_u').replaceAll('/', '_s');
}

/** The files under `directory`, none when it does not exist. */
async function scan(directory: string, pattern: string): Promise<string[]> {
	return Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: directory, onlyFiles: true })).catch(
		() => [],
	);
}

function isComponent(value: unknown): value is PageModule['component'] {
	return typeof value === 'function';
}

async function loadPages(root: string): Promise<PageModule[]> {
	const directory = join(root, SOURCE, 'pages');

	const found = await scan(directory, '**/*.{tsx,jsx}');

	return Promise.all(
		found.sort().map(async (path) => {
			const file = join(directory, path);

			const module: { default?: unknown; hydrate?: unknown } = await import(file);

			if (!isComponent(module.default)) {
				throw new TypeError(`${relative(root, file)} has no default export: export its page.`);
			}

			return {
				name: path.replace(/\.[jt]sx$/, '').replaceAll(sep, '/'),
				file,
				component: module.default,
				hydrate: module.hydrate === true,
			};
		}),
	);
}

/** The version of the package that holds `file`. */
async function packageVersion(file: string): Promise<string> {
	let directory = dirname(file);

	while (!(await Bun.file(join(directory, 'package.json')).exists())) {
		directory = dirname(directory);
	}

	return String((await Bun.file(join(directory, 'package.json')).json()).version);
}

/** Changes when the application's sources do, or the React or framework built into the scripts. */
async function sourceHash(root: string): Promise<string> {
	const directory = join(root, SOURCE);

	const files = await scan(directory, '**/*');

	const hash = new Bun.CryptoHasher('sha256');

	// An application without sources may have neither installed.
	if (files.length) {
		hash.update(`react@${await packageVersion(Bun.resolveSync('react', root))}\0`);
		hash.update(`framework@${await packageVersion(import.meta.path)}\0`);
	}

	for (const path of files.sort()) {
		const contents = await Bun.file(join(directory, path)).bytes();

		hash.update(`${path.replaceAll(sep, '/')}\0${contents.byteLength}\0`);
		hash.update(contents);
	}

	return hash.digest('hex');
}

function within(directory: string, file: string): boolean {
	return file.startsWith(directory + sep);
}

/** The route names written in a page and in the files under `resources/js` it imports. */
async function namedRoutes(root: string, page: string): Promise<string[]> {
	const sources = join(root, SOURCE);

	const names = new Set<string>();

	const seen = new Set<string>();

	const queue = [page];

	for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
		if (seen.has(file) || !/\.[jt]sx?$/.test(file)) {
			continue;
		}

		seen.add(file);
		const transpiler = new Bun.Transpiler({ loader: file.endsWith('x') ? 'tsx' : 'ts' });

		const source = await Bun.file(file).text();

		// Transpiled, so that comments and type imports name nothing.
		for (const [, , name = ''] of transpiler.transformSync(source).matchAll(ROUTE_NAME)) {
			names.add(name);
		}

		// The build has resolved each of these; a path alias may point back into the sources.
		for (const { path } of transpiler.scanImports(source)) {
			const imported = Bun.resolveSync(path, dirname(file));

			if (within(sources, imported)) {
				queue.push(imported);
			}
		}
	}

	return [...names].sort();
}

/** Why page code may not import `path`, or undefined when it may. */
function refusedImport(root: string, path: string, importer: string): string | undefined {
	if (path === 'bun' || path.startsWith('bun:') || isBuiltin(path)) {
		return 'Page code runs in the browser and cannot import it.';
	}

	if (ASSET_IMPORT.test(path)) {
		return 'Pages import no stylesheet or asset files: put them in public/ and link them from resources/js/layout.tsx.';
	}

	if (path === CLIENT) {
		return undefined;
	}

	if (path.startsWith('@getstrata/')) {
		return `Page code imports only ${CLIENT} from the framework; use "import type" for types.`;
	}

	const resolved = Bun.resolveSync(path, dirname(importer));

	return within(join(root, SOURCE), resolved) || resolved.includes(`${sep}node_modules${sep}`)
		? undefined
		: `It is outside ${SOURCE}: move it there, or use "import type" for a type.`;
}

function guard(root: string): import('bun').BunPlugin {
	return {
		name: 'strata-pages',
		setup(build) {
			build.onResolve({ filter: /.*/ }, ({ path, importer }) => {
				// One copy of React: the application's.
				if (/^react(?:-dom)?(?:\/|$)/.test(path)) {
					return { path: Bun.resolveSync(path, root) };
				}

				if (within(root, importer) && !importer.includes(`${sep}node_modules${sep}`)) {
					const refusal = refusedImport(root, path, importer);

					if (refusal) {
						throw new Error(`${relative(root, importer)} imports "${path}". ${refusal}`);
					}
				}

				return undefined;
			});
		},
	};
}

async function buildPages(root: string): Promise<PageBuild> {
	const hydrating = (await loadPages(root)).filter((page) => page.hydrate);

	const hash = await sourceHash(root);

	const files = new Map<string, Blob>();

	const compressed = new Map<string, Blob>();

	if (!hydrating.length) {
		return { hash, pages: {}, files, compressed };
	}

	const hydrate = Bun.resolveSync('#bootstrap/react/hydrate', import.meta.dir);

	const entries = Object.fromEntries(
		hydrating.map((page) => [
			join(ENTRIES, `${entryName(page.name)}.ts`),
			`import { hydratePage } from ${JSON.stringify(hydrate)};\nimport page from ${JSON.stringify(page.file)};\nhydratePage(page);\n`,
		]),
	);

	const result = await Bun.build({
		entrypoints: Object.keys(entries),
		files: entries,
		// The entries are not on disk, so their directory cannot be the root.
		root,
		target: 'browser',
		format: 'esm',
		splitting: true,
		minify: true,
		env: 'disable',
		define: { 'process.env.NODE_ENV': '"production"' },
		naming: { entry: '[name]-[hash].[ext]', chunk: 'chunk-[hash].[ext]' },
		plugins: [guard(root)],
		throw: false,
	});

	if (!result.success) {
		throw new Error(`The page build failed:\n${result.logs.map(String).join('\n')}`);
	}

	for (const output of result.outputs) {
		files.set(output.path.replace(/^\.\//, ''), output);
	}

	const pages: Record<string, BuiltPage> = {};

	const entryScripts = new Map(
		result.outputs
			.filter((output) => output.kind === 'entry-point')
			.map((output) => {
				const path = output.path.replace(/^\.\//, '');

				// Without the hash Bun appends to the entry's name.
				return [path.replace(/-[^-]+\.js$/, ''), path];
			}),
	);

	for (const page of hydrating) {
		pages[page.name] = {
			script: entryScripts.get(entryName(page.name)) ?? '',
			routes: await namedRoutes(root, page.file),
		};
	}

	return { hash, pages, files, compressed };
}

/** What `strata build` leaves in `dist/pages`. */
async function writePageBuild(root: string): Promise<PageBuild> {
	const build = await buildPages(root);

	const directory = join(root, OUTPUT);

	await rm(directory, { recursive: true, force: true });
	await mkdir(directory, { recursive: true });

	for (const [name, file] of build.files) {
		await Bun.write(join(directory, name), file);
		await Bun.write(join(directory, `${name}.gz`), Bun.gzipSync(await file.arrayBuffer()));
	}

	await Bun.write(
		join(directory, MANIFEST),
		`${JSON.stringify({ hash: build.hash, pages: build.pages, files: [...build.files.keys()] }, null, 2)}\n`,
	);

	return build;
}

/** The written build, refused when it is missing or older than the sources. */
async function readPageBuild(root: string): Promise<PageBuild> {
	const directory = join(root, OUTPUT);

	const manifest = Bun.file(join(directory, MANIFEST));

	const written: (Pick<PageBuild, 'hash' | 'pages'> & { files: string[] }) | undefined =
		(await manifest.exists()) ? await manifest.json() : undefined;

	if (!written || written.hash !== (await sourceHash(root))) {
		throw new Error(
			`Pages that hydrate need a browser build of the current resources/js, and ${OUTPUT} ${written ? 'is out of date' : 'does not exist'}. Run "strata build".`,
		);
	}

	return {
		hash: written.hash,
		pages: written.pages,
		files: new Map(written.files.map((name) => [name, Bun.file(join(directory, name))])),
		compressed: new Map(
			written.files.map((name) => [name, Bun.file(join(directory, `${name}.gz`))]),
		),
	};
}

export type { PageBuild, PageModule };
export { buildPages, loadPages, readPageBuild, writePageBuild };
