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

/** A parameter of a generated factory that takes a parent's key. */
interface FactoryParent {
	readonly name: string;
	readonly type: 'number' | 'string';
	readonly column: string;
	readonly model: string;
}

/** What a generated factory takes, for the generators that call it from a test. */
interface FactorySignature {
	readonly tenant: boolean;
	/** The `[column, model]` of each parent parameter, in order. */
	readonly parents: readonly (readonly [string, string])[];
}

const MARKER = '// strata:factory ';

/** The marker is a comment in the developer's file, so it may have been edited into anything. */
function markerSignature(text: string): FactorySignature | undefined {
	let value: unknown;

	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}

	return isSignature(value) ? value : undefined;
}

function isSignature(value: unknown): value is FactorySignature {
	if (typeof value !== 'object' || value === null) {
		return false;
	}

	const parents: unknown = Reflect.get(value, 'parents');

	return (
		typeof Reflect.get(value, 'tenant') === 'boolean' &&
		Array.isArray(parents) &&
		parents.every(
			(pair: unknown) =>
				Array.isArray(pair) && pair.length === 2 && pair.every((item) => typeof item === 'string'),
		)
	);
}

function factoryMarker(defaults: {
	readonly rls: boolean;
	readonly parameters?: readonly FactoryParent[];
}): string {
	const signature: FactorySignature = {
		tenant: defaults.rls,
		parents: (defaults.parameters ?? []).map(({ column, model }) => [column, model]),
	};

	return `${MARKER}${JSON.stringify(signature)}`;
}

/**
 * The signature of a factory a generator wrote and nobody reshaped. A factory of any other shape
 * (the starter's user factory, a hand-written one) returns nothing and is not called, and one
 * whose marker no longer reads is `unreadable`.
 */
function factorySignature(
	source: string,
	model: string,
): FactorySignature | 'unreadable' | undefined {
	const marker = source.split('\n').find((line) => line.startsWith(MARKER));

	const parameters = new RegExp(`\\nexport function create${model}Factory\\(([^)]*)\\)`).exec(
		source,
	);

	if (!marker || !parameters) {
		return undefined;
	}

	const signature = markerSignature(marker.slice(MARKER.length));

	if (!signature) {
		return 'unreadable';
	}

	const count = (parameters[1] ?? '').split(',').filter((item) => item.trim()).length;

	return count === signature.parents.length + (signature.tenant ? 1 : 0) ? signature : undefined;
}

function factorySegments(classParts: string[]) {
	return ['src', 'db', 'factories', ...classParts.slice(0, -1), `${classParts.at(-1)}Factory.ts`];
}

function factoryScaffold(
	classParts: string[],
	recordPath = `${join(process.cwd(), 'src', 'models', ...classParts)}.ts`,
	defaults?: {
		readonly values: string[];
		readonly rls: boolean;
		/** The database assigns this key, so a definition leaves it out. */
		readonly generatedKey?: string;
		/** Further factory parameters, after the tenant: the parents a record must reference. */
		readonly parameters?: readonly FactoryParent[];
	},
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

	const parameters = defaults
		? [
				...(defaults.rls ? ['tenantId: number'] : []),
				...(defaults.parameters ?? []).map(({ name, type }) => `${name}: ${type}`),
			].join(', ')
		: `definition: () => ${modelName}Record`;

	// Every other column is required: one the definition misses is a type error.
	const record = defaults?.generatedKey
		? `Omit<${attributes}, "${defaults.generatedKey}"> & { ${defaults.generatedKey}?: number }`
		: attributes;

	const declaration = defaults
		? `type ${modelName}Record = ${record};

`
		: `type ${modelName}Attributes = ${attributes};

type Key = ClassModelKey<typeof ${model}>;

type ${modelName}Record = ${modelName}Attributes[Key] extends number
  ? Omit<${modelName}Attributes, Key> & Partial<Pick<${modelName}Attributes, Key>>
  : ${modelName}Attributes;

`;

	const body = defaults
		? `  const definition = () => (${defaults.values.length ? `{ ${defaults.values.join(', ')} }` : '{}'});

`
		: '';

	const content = `import { createFactory } from "@getstrata/core/database/factory";
import type { ${defaults ? '' : 'ClassModelKey, '}ModelAttributes } from "@getstrata/core/database/model";
import { ${imported} } from "${recordImport}";

${declaration}// Use make() for attributes in memory. Call create() for a model in the current scope.${defaults ? `\n${factoryMarker(defaults)}` : ''}
export function create${modelName}Factory(${parameters}) {
${body}  return createFactory<${modelName}Record, ${model}>({
    definition,
    persist: (values) => ${model}.create({}, values),
  });
}
`;

	return { segments, content, label: 'Factory' };
}

export type { FactorySignature };
export { factoryScaffold, factorySignature, makeFactoryCommand };
