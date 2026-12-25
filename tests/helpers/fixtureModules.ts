import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { AppModule } from '../../src/bootstrap/contracts';

/** The modules of a fixture directory, one folder each, in their declared order. */
export async function fixtureModules(directory: string): Promise<readonly AppModule[]> {
	const folders = (await readdir(directory, { withFileTypes: true }))
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort();

	const modules: AppModule[] = await Promise.all(
		folders.map(async (name) => (await import(join(directory, name, 'index.ts'))).default),
	);

	return modules.sort((left, right) => (left.order ?? 100) - (right.order ?? 100));
}
