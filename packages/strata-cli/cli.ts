#!/usr/bin/env bun
import { outdatedBunRefusal } from './src/bunVersion.ts';

const refusal = outdatedBunRefusal(Bun.version);

if (refusal) {
	console.error(refusal);
	process.exit(1);
}

// Loaded only after the version check, so an older Bun never evaluates the command modules.
const { findApplicationRoot } = await import('@getstrata/core/runtime/appEnv');

const root = findApplicationRoot(process.cwd());

// An application's .env, bunfig.toml and relative paths are read from its root, which Bun
// takes from the working directory it starts in.
if (root && root !== process.cwd()) {
	const { spawnBun } = await import('./src/spawnBun.ts');

	process.exit(await spawnBun({ root }, [import.meta.path, ...process.argv.slice(2)]));
}

const { runCli } = await import('./src/runCli.ts');

await runCli();
