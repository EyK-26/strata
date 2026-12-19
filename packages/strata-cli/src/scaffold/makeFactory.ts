import { dirname, join, relative, sep } from 'node:path';

import { appRelativePath, scaffoldArguments, writeScaffoldFile } from './scaffoldFile';
import { moduleDirectory, toKebabCase, toPascalCase } from './utils';

async function makeFactoryCommand(...args: string[]): Promise<void> {
	const parsed = scaffoldArguments('make:factory', args);

	if (!parsed) {
		return;
	}

	const [name] = parsed;

	const classParts = name.split('/').map(toPascalCase);

	const leaf = classParts.at(-1) ?? '';

	classParts[classParts.length - 1] = leaf.replace(/Factory$/, '') || leaf;

	const modelName = classParts.join('');

	const filePath = join(process.cwd(), ...factorySegments(classParts));

	if (await Bun.file(filePath).exists()) {
		throw new Error(`Factory already exists: ${filePath}`);
	}

	const standalone = `${join(process.cwd(), 'src', 'models', ...classParts)}.ts`;

	const module = await moduleDirectory(toKebabCase(modelName));

	const candidates = [
		standalone,
		join(module, 'models', `${modelName}.ts`),
		join(module, 'types.ts'),
		join(module, 'model.ts'),
	];

	let recordPath: string | undefined;

	for (const candidate of candidates) {
		if (await Bun.file(candidate).exists()) {
			recordPath = candidate;
			break;
		}
	}

	if (!recordPath) {
		throw new Error(
			`Model ${modelName} was not found. Create it with make:model or make:module before make:factory.`,
		);
	}

	const { segments, content, label } = factoryScaffold(
		classParts,
		recordPath,
		candidates.indexOf(recordPath) < 2,
	);

	const path = await writeScaffoldFile(segments, content, label);

	console.log(`Created factory: ${appRelativePath(path)}`);
}

function factorySegments(classParts: string[]) {
	return ['src', 'db', 'factories', ...classParts.slice(0, -1), `${classParts.at(-1)}Factory.ts`];
}

function factoryScaffold(
	classParts: string[],
	recordPath = `${join(process.cwd(), 'src', 'models', ...classParts)}.ts`,
	modelClass = true,
	defaults?: { readonly values: string[]; readonly rls: boolean },
) {
	const segments = factorySegments(classParts);

	const filePath = join(process.cwd(), ...segments);

	const modelName = classParts.join('');

	let recordImport = relative(dirname(filePath), recordPath).split(sep).join('/');

	if (!recordImport.startsWith('.')) {
		recordImport = `./${recordImport}`;
	}

	const content = `import { createFactory, type FactoryPersist } from "@getstrata/core/database/factory";
${
	modelClass
		? `import type { ModelAttributes } from "@getstrata/core/database/model";
import type { ${modelName} as FactoryModel } from "${recordImport}";

type ${modelName}Record = ModelAttributes<FactoryModel>;`
		: `import type { ${modelName}Record } from "${recordImport}";`
}

${
	defaults
		? `export function create${modelName}Factory(${defaults.rls ? 'tenantId: number, ' : ''}persist?: FactoryPersist<${modelName}Record>) {
  return createFactory<${modelName}Record>({
    definition: () => ({ ${defaults.values.join(', ')} }),
    persist,
  });
}`
		: `// Define your model's required attributes here, or pass a shared fixture from your tests.
export function create${modelName}Factory(definition: () => ${modelName}Record, persist?: FactoryPersist<${modelName}Record>) {
  return createFactory({ definition, persist });
}`
}

// Use .make() for an in-memory record. For .create(), bind persist to the current session:
// async values => (await database.model(${modelName}).create(values)).toObject()

`;

	return { segments, content, label: 'Factory' };
}

export { factoryScaffold, makeFactoryCommand };
