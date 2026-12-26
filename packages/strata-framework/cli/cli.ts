#!/usr/bin/env bun
// No static imports: the build puts the refusal of an older Bun first, and an imported module
// would be evaluated before it.
const { findApplicationRoot } = await import('#core/runtime/appEnv');

const { applicationCli } = await import('./applicationCli.ts');

const root = findApplicationRoot(process.cwd());

const other = root ? applicationCli(root) : undefined;

// An application's .env, bunfig.toml and relative paths are read from its root, which Bun
// takes from the working directory it starts in.
if (root && (other || root !== process.cwd())) {
	const { spawnBun } = await import('./spawnBun.ts');

	process.exit(await spawnBun({ root }, [other ?? import.meta.path, ...process.argv.slice(2)]));
}

const { runCli } = await import('./runCli.ts');

await runCli();

export {};
