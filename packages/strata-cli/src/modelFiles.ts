/** Where an application's model classes are declared. */
import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

import { type AnyModelClass, isModelClass } from '@getstrata/core/database/model';

import { resolveApp } from './resolveApp.ts';

interface ModelSource {
	/** The class's own name, which relations and `model:*` commands use. */
	readonly className: string;
	/** Absolute path of the file that declares it. */
	readonly file: string;
	readonly exportName: string;
	readonly model: AnyModelClass;
}

/** Every model class exported by a file that calls `defineModel`. */
async function findModelSources(root = process.cwd()): Promise<ModelSource[]> {
	const app = await resolveApp(root);

	const directories = [join(app.root, 'src')];

	const modules = app.modulesDirectory;

	if (modules && relative(directories[0] ?? '', modules).startsWith('..')) {
		directories.push(modules);
	}

	const found = new Map<AnyModelClass, ModelSource>();

	for (const directory of directories.filter((candidate) => existsSync(candidate))) {
		const files = [...new Bun.Glob('**/*.{ts,tsx}').scanSync({ cwd: directory, absolute: true })];

		for (const file of files.sort()) {
			if (
				/\.(?:d|test)\.tsx?$/.test(file) ||
				!(await Bun.file(file).text()).includes('defineModel(')
			) {
				continue;
			}

			const exports: object = await import(pathToFileURL(file).href);

			for (const [exportName, value] of Object.entries(exports)) {
				if (isModelClass(value) && !found.has(value)) {
					const className = String(Reflect.get(value, 'name'));

					found.set(value, { className, file, exportName, model: value });
				}
			}
		}
	}

	return [...found.values()];
}

export type { ModelSource };
export { findModelSources };
