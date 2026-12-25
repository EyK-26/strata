#!/usr/bin/env bun
/** Build every core entry in one graph so classes, brands and execution carriers have one owner. */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

import { packageRuntime, runtimeGuardBanner } from './runtime-guard';
import { renderSubpathEntry } from './subpath-entry';

interface CoreManifest {
	exports: Record<string, { types: string; browser?: string; import: string; default: string }>;
	imports: Record<string, { types: string; default: string }>;
}

// Application services can be provided by a source workspace or an installed package.
// Keep the token brand and the implicit execution/view tokens at their public module owners.
export const tokenOwners = new Set([
	'@getstrata/core/contracts/token',
	'@getstrata/core/contracts/executionContext',
	'@getstrata/core/view/tokens',
]);

const privateSources: Readonly<Record<string, string>> = {
	'#strata-orm-internal': 'database/ormInternal',
	'#strata-orm-runtime': 'database/ormRuntime',
};

/** These public facades deliberately omit private ORM construction capabilities. */
export function ormEntry(subpath: string, module: string, definitions: string): string | undefined {
	const source = JSON.stringify(module);

	if (subpath === 'database/tableQuery') {
		return 'export { TableQuery, projectPluck, uniqueColumnSelect } from ' + source + ';\n';
	}

	// Both public model factories delegate to the same advanced definition builder.
	// Keep the low-level subpath's narrower type contract and share the public callable.
	if (subpath === 'database/definitions') {
		const declaration = JSON.stringify(join(dirname(module), 'modelDeclaration.ts'));

		return `export * from ${source};\nexport { defineModel } from ${declaration};\n`;
	}

	if (subpath !== 'database/model') {
		return undefined;
	}

	return [
		'export { DB, Model, ModelQuery, defineAccountModel, defineModel, field, isModelClass, modelColumns, modelFieldKind, modelTable,',
		'BelongsToManyRelationQuery, BelongsToRelationQuery, HasManyRelationQuery,',
		'HasManyThroughRelationQuery, HasOneRelationQuery, MorphManyRelationQuery,',
		'MorphOneRelationQuery, MorphToRelationQuery, applyCasts, dehydrateValue,',
		'filterMassAssignable, hydrateValue, escapeLike, op } from ' + source + ';',
		'export type { AnyModelClass, AuthoredModelClass, ClassModelInstance, ClassModelKey, ClassModelRow,',
		'InferModelFields, ModelClassOptions, ModelColumn, ModelField, ModelFields, ModelFieldType, RelatedRef,',
		'CastType, ModelAttributes, ModelProjection, ModelQueryResult, QueryExpression, QueryJsonValue } from ' +
			source +
			';',
		'export { modelEffects } from ' + JSON.stringify(definitions) + ';',
		'',
	].join('\n');
}

export function sourceForTypes(repository: string, types: string): string {
	if (!/^\.\/dist\/(?:core|framework)\/[\w/-]+\.d\.ts$/.test(types)) {
		throw new Error('Unsupported core declaration target: ' + types);
	}

	return join(repository, 'src', types.slice('./dist/'.length).replace(/\.d\.ts$/, '.ts'));
}

export async function buildCorePackage(
	packageDirectory = join(import.meta.dir, '../packages/strata-core'),
): Promise<void> {
	const repository = resolve(packageDirectory, '../..');

	const manifest: CoreManifest = JSON.parse(
		await readFile(join(packageDirectory, 'package.json'), 'utf8'),
	);

	const destination = join(packageDirectory, 'dist');

	const runtime = await packageRuntime(packageDirectory);

	const staging = await mkdtemp(join(tmpdir(), 'strata-core-build-'));

	try {
		const entrypoints: string[] = [];

		const aliases = new Map<string, string>();

		const declarations = new Map<string, string>();

		for (const [key, entry] of Object.entries(manifest.exports)) {
			const subpath = key.slice(2);

			const special = ['database/model', 'database/tableQuery'].includes(subpath);

			const source = special
				? join(repository, 'src/core', subpath + '.ts')
				: sourceForTypes(repository, entry.types);

			const specifier = key === '.' ? '@getstrata/core' : '@getstrata/core/' + subpath;

			aliases.set(specifier, source);

			if (key === './view/navigation' && entry.browser) {
				// The guard below re-exports the same compiled module the browser receives.
				continue;
			}

			const definitions = join(repository, 'src/core/database/definitions.ts');

			const input =
				ormEntry(subpath, source, definitions) ??
				renderSubpathEntry(await readFile(source, 'utf8'), source);

			const output = entry.import.replace('./dist/', '').replace(/\.js$/, '.ts');

			const path = join(staging, output);

			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, input);
			entrypoints.push(path);

			if (special) {
				const declaration = ormEntry(
					subpath,
					`../../core/${subpath}`,
					'../../core/database/definitions',
				);

				if (!declaration) {
					throw new Error(`Missing model declaration for ${subpath}`);
				}

				declarations.set(join(packageDirectory, entry.types), declaration);
			}
		}

		for (const [specifier, entry] of Object.entries(manifest.imports)) {
			const owner = privateSources[specifier];

			if (!owner) {
				throw new Error('Unsupported private core entry: ' + specifier);
			}

			const source = join(repository, 'src/core', owner + '.ts');

			aliases.set(specifier, source);
			const path = join(staging, entry.default.replace('./dist/', '').replace(/\.js$/, '.ts'));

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
					name: 'core-canonical-sources',
					setup(build) {
						build.onResolve({ filter: /^(?:@getstrata\/core(?:\/|$)|#strata-)/ }, (args) => {
							const path = aliases.get(args.path);

							if (!path) {
								throw new Error('Unknown core package import: ' + args.path);
							}

							return tokenOwners.has(args.path) ? { path: args.path, external: true } : { path };
						});
					},
				},
			],
		});

		if (!result.success) {
			throw new AggregateError(result.logs, 'Core package build failed.');
		}

		// Browser navigation is stateless and has no runtime dependencies on the server graph.
		// Keep the regular entry guarded even when browser bundlers have an alternative.
		const navigation = manifest.exports['./view/navigation'];

		if (navigation?.browser) {
			const browser = await Bun.build({
				entrypoints: [sourceForTypes(repository, navigation.types)],
				outdir: join(destination, 'browser'),
				target: 'browser',
				format: 'esm',
			});

			if (!browser.success) {
				throw new AggregateError(browser.logs, 'Browser navigation build failed.');
			}

			const entry = join(packageDirectory, navigation.import);

			const specifier = relative(
				dirname(entry),
				join(packageDirectory, navigation.browser),
			).replaceAll('\\', '/');

			await mkdir(dirname(entry), { recursive: true });
			await writeFile(
				entry,
				runtimeGuardBanner(runtime.name, runtime.bun) +
					'\nexport * from ' +
					JSON.stringify(specifier) +
					';\n',
			);
		}

		for (const [path, declaration] of declarations) {
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, declaration);
		}

		console.log(
			'Built core in one graph: ' +
				entrypoints.length +
				' entries, ' +
				result.outputs.filter((output) => output.kind === 'chunk').length +
				' shared chunks.',
		);
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	await buildCorePackage();
}
