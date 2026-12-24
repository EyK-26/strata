import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const repository = resolve(import.meta.dir, '../..');

/** Write a tsconfig resolving `@getstrata/*` to this repository's sources from any directory. */
async function writeSourceTsconfig(path: string): Promise<string> {
	const config = JSON.parse(await readFile(join(repository, 'tsconfig.json'), 'utf8'));

	const paths: Record<string, string[]> = config.compilerOptions.paths;

	for (const [alias, targets] of Object.entries(paths)) {
		paths[alias] = targets.map((target) => resolve(repository, target));
	}

	await writeFile(path, JSON.stringify(config));

	return path;
}

export { writeSourceTsconfig };
