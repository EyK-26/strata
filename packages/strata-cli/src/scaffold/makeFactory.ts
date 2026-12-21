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

	const moduleModel = join(module, 'models', `${modelName}.ts`);

	const recordPath = (await Bun.file(standalone).exists()) ? standalone : moduleModel;

	if (!(await Bun.file(recordPath).exists())) {
		throw new Error(
			`Model ${modelName} was not found. Create it with make:model or make:module before make:factory.`,
		);
	}

	const { segments, content, label } = factoryScaffold(classParts, recordPath);

	const path = await writeScaffoldFile(segments, content, label);

	console.log(`Created factory: ${appRelativePath(path)}`);
}

function factorySegments(classParts: string[]) {
	return ['src', 'db', 'factories', ...classParts.slice(0, -1), `${classParts.at(-1)}Factory.ts`];
}

function factoryScaffold(
	classParts: string[],
	recordPath = `${join(process.cwd(), 'src', 'models', ...classParts)}.ts`,
	defaults?: { readonly values: string[]; readonly rls: boolean; readonly generatedKey?: string },
) {
	const segments = factorySegments(classParts);

	const filePath = join(process.cwd(), ...segments);

	const modelName = classParts.join('');

	let recordImport = relative(dirname(filePath), recordPath).split(sep).join('/');

	if (!recordImport.startsWith('.')) {
		recordImport = `./${recordImport}`;
	}

	const model = ['ClassModelKey', 'Key', 'ModelAttributes'].includes(modelName)
		? 'FactoryModel'
		: modelName;

	const imported = model === modelName ? modelName : `${modelName} as ${model}`;

	const attributes = `ModelAttributes<${model}>`;

	const record = defaults?.generatedKey
		? `Omit<${attributes}, "${defaults.generatedKey}"> & { ${defaults.generatedKey}?: number }`
		: attributes;

	const declaration = defaults
		? `type ${modelName}Record = ${record};`
		: `type ${modelName}Attributes = ${attributes};

type Key = ClassModelKey<typeof ${model}>;

type ${modelName}Record = ${modelName}Attributes[Key] extends number
  ? Omit<${modelName}Attributes, Key> & Partial<Pick<${modelName}Attributes, Key>>
  : ${modelName}Attributes;`;

	const content = `import { createFactory } from "@getstrata/core/database/factory";
import type { ${defaults ? '' : 'ClassModelKey, '}ModelAttributes } from "@getstrata/core/database/model";
import { ${imported} } from "${recordImport}";

${declaration}

// Use make() for attributes in memory. Call create() for a model in the current scope.
export function create${modelName}Factory(${defaults ? (defaults.rls ? 'tenantId: number' : '') : `definition: () => ${modelName}Record`}) {
  return createFactory<${modelName}Record, ${model}>({
    definition${defaults ? `: () => (${defaults.values.length ? `{ ${defaults.values.join(', ')} }` : '{}'})` : ''},
    persist: (values) => ${model}.create({}, values),
  });
}
`;

	return { segments, content, label: 'Factory' };
}

export { factoryScaffold, makeFactoryCommand };
