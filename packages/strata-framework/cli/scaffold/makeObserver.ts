import { dirname, join, relative, sep } from 'node:path';

import type { CommandInput, StrataAppConfig } from '../types.ts';

import { appRelativePath, scaffoldNameParts, writeScaffoldFile } from './scaffoldFile';
import { toPascalCase } from './utils';

/** An observer of an existing model, in src/observers where the application reads it. */
async function run(_app: StrataAppConfig, { args }: CommandInput): Promise<void> {
	const parts = scaffoldNameParts(args.Name, 'make:observer').map(toPascalCase);

	const name = parts.pop() ?? '';

	const modelName = name.replace(/Observer$/, '') || name;

	const modelFile = join(process.cwd(), 'src', 'models', ...parts, `${modelName}.ts`);

	if (!(await Bun.file(modelFile).exists())) {
		throw new Error(
			`Model ${modelName} was not found. Create it with make:model before make:observer.`,
		);
	}

	const segments = ['src', 'observers', ...parts, `${modelName}Observer.ts`];

	const from = relative(dirname(join(process.cwd(), ...segments)), modelFile)
		.split(sep)
		.join('/')
		.replace(/\.ts$/, '');

	const record = modelName.charAt(0).toLowerCase() + modelName.slice(1);

	const content = `import { defineObserver } from "@getstrata/framework/listeners";

import { ${modelName} } from "${from}";

export default defineObserver(${modelName}, {
  // Runs after the insert. Inside DB.transaction a throw undoes it; without one the row stays.
  created(${record}) {
    void ${record}.id;
  },
});
`;

	const path = await writeScaffoldFile(segments, content, 'Observer');

	console.log(`Created Observer in: ${appRelativePath(path)}`);
	console.log(`Application startup discovers it in src/observers and runs it for ${modelName}.`);
}

export { run };
