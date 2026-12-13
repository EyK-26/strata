import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

const transpiler = new Bun.Transpiler({ loader: 'js', target: 'bun' });

/** Check the complete emitted graph, including lazy chunks, without evaluating it. */
export async function readCoreBuildGraph(directory: string) {
	const root = resolve(directory);

	const files: Array<{
		path: string;
		source: string;
		imports: ReturnType<typeof transpiler.scan>['imports'];
	}> = [];

	async function visit(folder: string): Promise<void> {
		for (const entry of await readdir(folder, { withFileTypes: true })) {
			const path = join(folder, entry.name);

			if (entry.isDirectory()) {
				await visit(path);
			} else if (entry.name.endsWith('.js')) {
				const source = await readFile(path, 'utf8');

				files.push({
					path: relative(root, path),
					source,
					imports: transpiler.scan(source).imports,
				});
			}
		}
	}

	await visit(root);
	const included = new Set(files.map((file) => resolve(root, file.path)));

	for (const file of files) {
		for (const dependency of file.imports) {
			if (!dependency.path.startsWith('.')) {
				continue;
			}

			const target = resolve(root, dirname(file.path), dependency.path);

			assert(
				included.has(target),
				'Missing or escaping split dependency: ' + file.path + ' -> ' + dependency.path,
			);
		}
	}

	return files;
}
