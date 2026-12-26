#!/usr/bin/env bun
/**
 * Build @getstrata/framework: the public paths, the command line and the processes it starts, in
 * one splitting graph, so that every module (and every class, token and registry) ships once.
 * The browser gets a graph of its own: it has no Bun and never loads the server's copy.
 */
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { rewriteDeclarationTree } from './rewrite-declaration-specifiers';
import { packageRuntime, runtimeExitBanner, runtimeGuardBanner } from './runtime-guard';

/** Files the command line runs as processes of their own. */
const CLI_ENTRIES = ['cli/cli.ts', 'cli/serveEntry.ts', 'cli/typecheckGuard.ts'];

async function bundle(options: Parameters<typeof Bun.build>[0]): Promise<void> {
	const result = await Bun.build({ ...options, format: 'esm', splitting: true, throw: false });

	if (!result.success) {
		throw new AggregateError(result.logs, 'Framework build failed.');
	}
}

async function buildFrameworkPackage(
	packageDirectory = join(import.meta.dir, '../packages/strata-framework'),
): Promise<void> {
	const repository = resolve(packageDirectory, '../..');

	const manifest: { exports: Record<string, unknown> } = JSON.parse(
		await readFile(join(packageDirectory, 'package.json'), 'utf8'),
	);

	const areas = Object.keys(manifest.exports).map((path) =>
		join(packageDirectory, 'src', `${path.slice(2)}.ts`),
	);

	const destination = join(packageDirectory, 'dist');

	const runtime = await packageRuntime(packageDirectory);

	const banner = runtimeGuardBanner(runtime.name, runtime.bun);

	await rm(destination, { recursive: true, force: true });

	await bundle({
		entrypoints: [...areas, ...CLI_ENTRIES.map((entry) => join(packageDirectory, entry))],
		root: packageDirectory,
		outdir: destination,
		target: 'bun',
		packages: 'external',
		banner,
		naming: { entry: '[dir]/[name].[ext]', chunk: 'chunks/[name]-[hash].[ext]' },
	});

	// The command line prints its refusal instead, before anything else is loaded.
	const bin = join(destination, 'cli/cli.js');

	await writeFile(
		bin,
		(await readFile(bin, 'utf8')).replace(banner, runtimeExitBanner(runtime.name, runtime.bun)),
	);

	await bundle({
		entrypoints: [
			join(packageDirectory, 'src/react.ts'),
			join(repository, 'src/bootstrap/react/hydrate.ts'),
		],
		outdir: join(destination, 'browser'),
		target: 'browser',
		packages: 'external',
		naming: { entry: '[name].[ext]', chunk: 'chunks/[name]-[hash].[ext]' },
	});

	const compiled = Bun.spawnSync(
		[
			process.execPath,
			join(repository, 'node_modules/typescript/bin/tsc'),
			'-p',
			join(packageDirectory, 'tsconfig.build.json'),
		],
		{ cwd: packageDirectory, stdout: 'inherit', stderr: 'inherit' },
	);

	if (!compiled.success) {
		throw new Error('Framework declarations failed to build.');
	}

	await rewriteDeclarationTree(join(destination, 'types'));
}

if (import.meta.main) {
	await buildFrameworkPackage();
}

export { buildFrameworkPackage };
