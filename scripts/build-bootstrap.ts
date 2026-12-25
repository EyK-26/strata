#!/usr/bin/env bun
/**
 * Build the bootstrap root and every public and private entry in one splitting graph.
 *
 * Separately bundled entries each carry their own copy of what they inline: a service token,
 * class, WeakMap or registry defined in a module that two bundles inline exists twice, and an
 * application that imports one copy from the root and the other from a subpath gets two
 * identities (for example `bootstrap.events` registered under one symbol and required under
 * another). One graph gives every bootstrap module exactly one owner in a shared chunk.
 * `@getstrata/core` stays external: bootstrap reaches it only through its public subpaths.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { packageRuntime, runtimeGuardBanner } from './runtime-guard';
import { renderSubpathEntry } from './subpath-entry';

interface BootstrapManifest {
	exports: Record<string, { types: string; browser?: string; import: string; default: string }>;
	imports: Record<string, { types: string; default: string }>;
}

const privateSources: Readonly<Record<string, string>> = {
	'#strata-http-kernel': 'httpKernel',
	'#strata-http-route': 'ownedHttpRoute',
};

/** Source module behind a bootstrap package specifier, or undefined when it is not one. */
export function bootstrapSourceFor(
	repository: string,
	specifier: string,
	exportedSubpaths: ReadonlySet<string>,
): string | undefined {
	if (specifier === '@getstrata/bootstrap') {
		return join(repository, 'src/bootstrap/public-api.ts');
	}

	const privateSource = privateSources[specifier];

	if (privateSource) {
		return join(repository, 'src/bootstrap', `${privateSource}.ts`);
	}

	if (!specifier.startsWith('@getstrata/bootstrap/')) {
		return undefined;
	}

	const subpath = specifier.slice('@getstrata/bootstrap/'.length);

	if (!exportedSubpaths.has(subpath)) {
		throw new Error(`Bootstrap imports an unexported bootstrap subpath: ${specifier}`);
	}

	return join(repository, 'src/bootstrap', `${subpath}.ts`);
}

/** Bootstrap reaches core only through its package specifiers, never a relative source path. */
export function assertBootstrapImport(
	repository: string,
	importer: string,
	resolved: string,
): void {
	if (
		!resolved.startsWith(join(repository, 'src') + sep) ||
		resolved.startsWith(join(repository, 'src/bootstrap') + sep)
	) {
		return;
	}

	throw new Error(
		`${relative(repository, importer)} imports ${relative(repository, resolved)} by a relative path. ` +
			'Bootstrap must import framework code through a public @getstrata/core subpath so it is not inlined twice.',
	);
}

/**
 * The entries a browser bundles, in one graph of their own: a browser has no Bun for the runtime
 * guard to find, and never loads these together with the server's copy.
 */
async function buildBrowserEntries(
	repository: string,
	destination: string,
	manifest: BootstrapManifest,
): Promise<void> {
	const entrypoints = Object.entries(manifest.exports)
		.filter(([, entry]) => entry.browser)
		.map(([key]) => join(repository, 'src/bootstrap', `${key.slice(2)}.ts`));

	const result = await Bun.build({
		entrypoints,
		root: join(repository, 'src/bootstrap'),
		outdir: join(destination, 'browser'),
		target: 'browser',
		format: 'esm',
		splitting: true,
		packages: 'external',
		naming: { entry: '[dir]/[name].[ext]', chunk: 'chunks/[name]-[hash].[ext]' },
		throw: false,
	});

	if (!result.success) {
		throw new AggregateError(result.logs, 'Bootstrap browser build failed.');
	}
}

export async function buildBootstrapPackage(
	packageDirectory = join(import.meta.dir, '../packages/strata-bootstrap'),
): Promise<void> {
	const repository = resolve(packageDirectory, '../..');

	const manifest: BootstrapManifest = JSON.parse(
		await readFile(join(packageDirectory, 'package.json'), 'utf8'),
	);

	const exportedSubpaths = new Set(
		Object.keys(manifest.exports)
			.filter((key) => key !== '.')
			.map((key) => key.slice(2)),
	);

	// Bootstrap declarations compile against the built core declarations (tsconfig.types.json).
	if (
		!(await Bun.file(
			join(repository, 'packages/strata-core/dist/framework/public-api.d.ts'),
		).exists())
	) {
		throw new Error('Build @getstrata/core before @getstrata/bootstrap (bun run build:framework).');
	}

	const coreExports: Record<string, unknown> = JSON.parse(
		await readFile(join(repository, 'packages/strata-core/package.json'), 'utf8'),
	).exports;

	const destination = join(packageDirectory, 'dist');

	const runtime = await packageRuntime(packageDirectory);

	const staging = await mkdtemp(join(tmpdir(), 'strata-bootstrap-build-'));

	try {
		const entrypoints: string[] = [];

		const entries: Array<[output: string, source: string]> = [
			...Object.entries(manifest.exports).map(([key, entry]): [string, string] => [
				entry.import,
				key === '.'
					? join(repository, 'src/bootstrap/public-api.ts')
					: (bootstrapSourceFor(
							repository,
							`@getstrata/bootstrap/${key.slice(2)}`,
							exportedSubpaths,
						) ?? ''),
			]),
			...Object.entries(manifest.imports).map(([specifier, entry]): [string, string] => [
				entry.default,
				bootstrapSourceFor(repository, specifier, exportedSubpaths) ?? '',
			]),
		];

		for (const [output, source] of entries) {
			const path = join(staging, output.replace('./dist/', '').replace(/\.js$/, '.ts'));

			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, renderSubpathEntry(await readFile(source, 'utf8'), source));
			entrypoints.push(path);
		}

		await rm(destination, { recursive: true, force: true });
		const result = await Bun.build({
			entrypoints,
			root: staging,
			outdir: destination,
			target: 'bun',
			format: 'esm',
			splitting: true,
			packages: 'external',
			banner: runtimeGuardBanner(runtime.name, runtime.bun),
			naming: { entry: '[dir]/[name].[ext]', chunk: 'chunks/[name]-[hash].[ext]' },
			plugins: [
				{
					name: 'bootstrap-canonical-sources',
					setup(build) {
						// Core is a peer package: keep its public subpaths external, never its sources.
						build.onResolve({ filter: /^@getstrata\/core(?:\/|$)/ }, (args) => {
							const key =
								args.path === '@getstrata/core'
									? '.'
									: `./${args.path.slice('@getstrata/core/'.length)}`;

							if (!(key in coreExports)) {
								throw new Error(`Bootstrap imports an unexported core subpath: ${args.path}`);
							}

							return { path: args.path, external: true };
						});
						build.onResolve({ filter: /^(?:@getstrata\/bootstrap(?:\/|$)|#strata-)/ }, (args) => {
							const path = bootstrapSourceFor(repository, args.path, exportedSubpaths);

							if (!path) {
								throw new Error(`Unknown bootstrap package import: ${args.path}`);
							}

							return { path };
						});
						build.onResolve({ filter: /^\.\.?\// }, (args) => {
							assertBootstrapImport(
								repository,
								args.importer,
								resolve(dirname(args.importer), args.path),
							);

							return undefined;
						});
					},
				},
			],
		});

		if (!result.success) {
			throw new AggregateError(result.logs, 'Bootstrap package build failed.');
		}

		await buildBrowserEntries(repository, destination, manifest);

		console.log(
			`Built bootstrap in one graph: ${entrypoints.length} entries, ${
				result.outputs.filter((output) => output.kind === 'chunk').length
			} shared chunks.`,
		);
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	await buildBootstrapPackage();
}
