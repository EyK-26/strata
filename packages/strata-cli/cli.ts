#!/usr/bin/env bun
import { outdatedBunRefusal } from './src/bunVersion.ts';

const refusal = outdatedBunRefusal(Bun.version);

if (refusal) {
	console.error(refusal);
	process.exit(1);
}

// Loaded only after the version check, so an older Bun never evaluates the command modules.
const { runCli } = await import('./src/runCli.ts');

await runCli();
